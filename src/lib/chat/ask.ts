// ---------------------------------------------------------------------------
// Shared Q&A handler - the core SSE chat pipeline.
//
// Used by POST /api/chat for both auth kinds: JWT sessions and API keys
// (P7-1 public surface). The route layers API-key scope enforcement on top
// (see src/lib/apikeys/scopes.ts) and passes `allowApiKey` so key calls can
// resolve their owner; usage logging records the same URL.
//
// SSE events (asserted by tests - do not rename):
//   sources / token / done / error
// `error` also carries a machine-readable `code` (upstream_quota / upstream_auth
// / upstream_timeout / empty_response / internal) so the client can tell "retry"
// apart from "the provider key is dead"; see lib/chat/errors.ts.
// ---------------------------------------------------------------------------

import { AskRequest, type AskInput } from "@kai/shared/contracts/chat";
import { parseBody } from "@/lib/http/body";
import { getKb, getDocument } from "@/lib/kb/store";
import { retrieve } from "@/lib/rag/retriever";
import { generateStream } from "@/lib/rag/generator";
import { searchExternal } from "@/lib/external/provider";
import { rateLimit, kbRateLimit, rateLimitResponse, getRateLimitLimits } from "@/lib/rate-limit";
import type { RetrievedChunk, Citation } from "@/lib/rag/types";
import { suggestFollowUps } from "@/lib/rag/conversation-context";
import type { ChatMessage } from "@/lib/rag/conversation-context";
import {
  createConversation,
  getConversation,
  addMessage,
  popLastAssistantMessage,
} from "@/lib/chat/store";
import { deleteMessageFromDb } from "@/lib/db/persist";
import { recordQa } from "@/lib/billing/store";
import { canAccessKb } from "@/lib/team/store";
import { classifyChatError } from "@/lib/chat/errors";
import { getRequestUser, type RequestUser } from "@/lib/auth/guard";
import { runWithUser } from "@/lib/models/context";
import { createSseResponse, resolveSseIdleTimeoutMs } from "@/lib/sse-produce";
import { validateApiKey, logCall } from "@/lib/apikeys/store";
import type { ApiTraceHandle } from "@/lib/obs/trace";
import { reportError } from "@/lib/obs/errors";
import { log } from "@/lib/obs/log";

/** 追问提示词只取回答前这么多字（与 conversation-context 的 llmFollowUps 对齐）。 */
const FOLLOW_UP_PREVIEW_CHARS = 500;

export type ChatRequestBody = AskInput;

export interface ChatRequestOptions {
  /** Endpoint path recorded in the API-key call log. */
  endpoint: string;
  /** P7-1: only the versioned public API accepts scoped API keys. */
  allowApiKey?: boolean;
  /** Pre-authenticated user (integration callbacks such as bots, P7-2):
   *  skip the request-level auth resolution and act as this user. */
  user?: RequestUser;
  /** Skip the per-user rate-limit tier (integration callbacks are already
   *  limited by their own integration tier - the KB tier still applies). */
  skipUserTier?: boolean;
}

/** POST /api/chat  ->  text/event-stream (shared by /api/chat + /api/chat). */
export async function handleChatRequest(
  req: Request,
  trace: ApiTraceHandle,
  opts: ChatRequestOptions
): Promise<Response> {
  // P6-1: finalize the trace on early-exit paths (SSE autoEnd is disabled -
  // the stream's finally below finalizes instead).
  const early = (res: Response): Response => {
    trace.end(res.status);
    return res;
  };
  const startTime = Date.now();
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  const apiKey = bearerToken?.startsWith("kai_sk_") ? validateApiKey(bearerToken) : null;

  const authUser = opts.user ?? (await getRequestUser(req, { allowApiKey: opts.allowApiKey === true }));
  if (!authUser) return early(Response.json({ error: "未登录" }, { status: 401 }));

  // 注意：400（body 校验）先于 KB 404/403——kbId 只能从 body 解析出来，鉴权
  // 必须先拿到 kbId 才能判断。规范语义是「保持各 route 原有权限判断优先级」，
  // 不是机械地全站先 403 后 400（2026-12-12 C4 审计结论固化）。
  const parsed = await parseBody(req, AskRequest);
  if (!parsed.ok) return early(parsed.response);
  const body: ChatRequestBody = parsed.data;

  const kbId = body.kbId;
  const query = body.query.trim();

  const kb = getKb(kbId);
  if (!kb) return early(Response.json({ error: "知识库不存在" }, { status: 404 }));
  if (!canAccessKb(authUser, kb))
    return early(Response.json({ error: "无权访问该知识库" }, { status: 403 }));

  // P3-3: chat routes are skipped by the proxy (SSE), so enforce the user + KB
  // tiers here. Checked after auth/permission so invalid requests don't burn quota.
  if (!opts.skipUserTier) {
    const userRl = await rateLimit(`user:${authUser.id}`, getRateLimitLimits().base);
    if (!userRl.allowed) return early(rateLimitResponse(userRl, "user"));
  }
  const kbRl = await kbRateLimit(kbId);
  if (!kbRl.allowed) return early(rateLimitResponse(kbRl, "kb"));

  // P0-3: conversationId ownership check - never let a caller read / write
  // another user's private conversation. Without this, passing a foreign
  // conversation id would leak its chat history through the LLM context,
  // inject messages into it, and let `regenerate` delete other users' answers
  // (the conversations/[id] route already enforces owns(); /api/chat did not).
  let conv = body.conversationId ? getConversation(body.conversationId) : undefined;
  if (conv) {
    const isOwner = conv.userId === authUser.id && conv.workspaceId === authUser.workspaceId;
    if (!isOwner) {
      // Shared conversations (P4-1) are accessible via KB permissions - but
      // only within the caller's workspace and for the KB being queried.
      const sharedOk =
        !!conv.shared &&
        conv.kbId === kbId &&
        conv.workspaceId === authUser.workspaceId &&
        canAccessKb(authUser, kb);
      if (!sharedOk) {
        return early(Response.json({ error: "无权访问该会话" }, { status: 403 }));
      }
    } else if (conv.kbId !== kbId) {
      return early(Response.json({ error: "会话与知识库不匹配" }, { status: 400 }));
    }
  }
  if (!conv) conv = createConversation(kbId, query.slice(0, 24), authUser.id, authUser.workspaceId);
  // P5-3: regenerate - drop the previous assistant answer (memory + DB) so it
  // does not leak into the new generation's history, and skip adding another
  // user message (the question is already in history - adding it again would
  // duplicate it).
  let regenReplaced = false;
  if (body.regenerate) {
    // C3（2026-12-11 不变量审计）：共享会话对非 owner 是协作视图——可以追加
    // 消息（addMessage 广播是设计行为），但 regenerate 会删除最后一条回答
    // （内存 + DB），可能是他人的回答，必须仅 owner 可触发。
    if (conv.userId !== authUser.id) {
      return early(Response.json({ error: "无权重新生成共享会话的回答" }, { status: 403 }));
    }
    const removed = popLastAssistantMessage(conv.id);
    if (removed) {
      void deleteMessageFromDb(removed.id);
      regenReplaced = true;
    }
  }
  // Build conversation history for multi-turn context (exclude current query)
  const history: ChatMessage[] = (conv.messages ?? [])
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-6) // last 3 turns
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

  if (!regenReplaced) {
    addMessage(conv.id, { role: "user", content: query });
  }

  // P7-4: multimodal - describe uploaded images in demo mode (no real LLM),
  // or pass them through as content parts when a provider is configured.
  const images = (body.images ?? []).slice(0, 4);
  let effectiveQuery = query;
  let llmImages: typeof images | undefined;
  if (images.length > 0) {
    const { isLLMEnabled } = await import("@/lib/llm/provider");
    if (await isLLMEnabled()) {
      llmImages = images;
    } else {
      const { imageContextLine } = await import("@/lib/rag/vision");
      const lines: string[] = [];
      for (const img of images) {
        try {
          const buf = Buffer.from(img.data, "base64");
          const line = await imageContextLine(buf, img.mime);
          if (line) lines.push(line);
        } catch {
          // malformed image - skip
        }
      }
      if (lines.length > 0) {
        effectiveQuery = `${lines.join("\n")}\n问题：${query}`;
      }
    }
  }

  // The entire RAG flow runs inside the user's model context so the LLM
  // provider resolves THIS user's configured model.
  const doRag = async () => {
    const topK = Math.min(Math.max(body.topK ?? kb.settings.topK, 1), 20);
    let chunks: RetrievedChunk[] = await retrieve(kbId, effectiveQuery, topK);
    // P7-3: GraphRAG - when the KB has a knowledge graph, re-rank the
    // retrieved chunks via entity expansion (neighbor entities boost the
    // semantically-related chunks). Deterministic in demo mode.
    if (kb.settings.graphRag !== false) {
      try {
        const { graphRankChunks } = await import("@/lib/kg/graph-rag");
        chunks = graphRankChunks(kbId, query, chunks).chunks;
      } catch (err) {
        log.warn({ err }, "[chat] graphRag skipped");
      }
    }
    // P5-3: negative-feedback loop - down-weight chunks cited by an answer
    // the user disliked in THIS conversation, so later retrievals rank the
    // poor sources lower.
    const downvoted = new Set<string>();
    for (const m of conv!.messages) {
      if (m.role === "assistant" && m.feedback === "down") {
        for (const c of m.citations ?? []) downvoted.add(c.docId);
      }
    }
    if (downvoted.size > 0) {
      chunks = chunks
        .map((c) => (downvoted.has(c.docId) ? { ...c, score: c.score * 0.4 } : c))
        .sort((a, b) => b.score - a.score);
    }
    // P4-2: document-level permissions - drop chunks from private documents
    // (non-owner callers must not see their content through chat retrieval).
    if (authUser.id !== kb.ownerId) {
      chunks = chunks.filter((c) => {
        const doc = getDocument(c.docId);
        return !doc || doc.access !== "private";
      });
    }
    // 联网搜索：开启时同时检索外部 web 结果，合并进上下文，使回答可引用网络来源。
    if (body.webSearch) {
      const ext = await searchExternal(query, {
        config: { web: true, arxiv: false, github: false },
        maxPerSource: 5,
        deepCrawlTopN: 0,
      });
      const webChunks: RetrievedChunk[] = ext.map((r) => ({
        docId: r.id,
        docName: r.title,
        chunkIndex: 0,
        text: r.fullText || r.snippet,
        score: r.score,
        url: r.url,
        sourceType: r.sourceType,
        // 演示来源必须一路透传到 citation/SSE，不能冒充真实来源。
        ...(r.demo ? { demo: true } : {}),
      }));
      chunks = [...chunks, ...webChunks];
    }
    // 客户端断开 / 空闲超时 / 正常收尾都会 abort sse.signal（见 sse-produce），
    // 上游 LLM fetch 直接绑它，流一停生成就停（不烧 token）。
    let idleTimedOut = false;
    return createSseResponse(
      req,
      async (sse) => {
        const stopped = () => idleTimedOut || sse.signal.aborted || sse.closed;
        try {
          // Send chunk metadata upfront so the frontend can render citation
          // chips in real-time during streaming (before the final `done` event).
          sse.send({
            type: "sources",
            count: chunks.length,
            chunks: chunks.map((c) => ({
              n: 0, // assigned dynamically as [n] markers appear in the stream
              docId: c.docId,
              docName: c.docName,
              chunkIndex: c.chunkIndex,
              snippet: c.text.slice(0, 180),
              score: c.score,
              ...(c.url ? { url: c.url } : {}),
              ...(c.sourceType ? { sourceType: c.sourceType } : {}),
              ...(c.demo ? { demo: true } : {}),
            })),
          });
          let fullText = "";
          let citations: Citation[] = [];
          // 追问生成只依赖回答的前 500 字（llmFollowUps 内部 answer.slice(0, 500)），
          // 所以正文累计到这个长度后就与剩余流并行生成，而不是等流结束后再串行
          // 一次 LLM 往返去阻塞 `done`。短回答仍在流结束后生成，行为不变。
          let followUpsPromise: Promise<string[]> | null = null;

          // M-10: pass the stream-lifetime signal so a client disconnect cancels
          // the underlying LLM fetch (not just this loop).
          const gen = generateStream(effectiveQuery, chunks, history, body.temperature ?? 0.3, llmImages, sse.signal);
          let result;
          try {
            while (true) {
              // Stop generating as soon as the client disconnects / aborts.
              if (stopped()) break;
              const { value, done } = await gen.next();
              if (done) { result = value; break; }
              if (value.type === "token" && value.text) {
                fullText += value.text;
                // If send() returns false the client has gone away -- stop the loop.
                const ok = sse.send({ type: "token", text: value.text });
                if (!ok) break;
                if (!followUpsPromise && fullText.length >= FOLLOW_UP_PREVIEW_CHARS) {
                  followUpsPromise = suggestFollowUps(query, fullText, chunks, sse.signal);
                }
              }
            }
          } catch (err) {
            // 断开/超时已经中止了上游，AbortError 不是生成失败：保留用户已经看到
            // 的部分回答，走下面的落库分支，而不是当成 internal 500 上报。
            if (!stopped()) throw err;
          }
          if (result) citations = result.citations;

          // An empty stream is a failure, not an answer: persisting it would
          // create a blank assistant bubble in history and count the question
          // against the billing meter. (Client aborts land here too and are
          // deliberately kept: the partial text the user saw must survive.)
          if (!fullText.trim()) {
            // 客户端已走 / 空闲超时：不落空回答、不计量，也没人在听 error 帧。
            if (!stopped()) throw new Error("模型未返回内容（empty_response）");
          } else {
            const assistant = addMessage(conv!.id, { role: "assistant", content: fullText, citations });
            // Count this answered question against the current user's + workspace's meters.
            recordQa(authUser.id, authUser.workspaceId);
            // Generate follow-up question suggestions（长回答时此时已与流并行完成大半）
            // 流已关闭时不再额外发起上游 LLM 调用。
            const followUps = stopped()
              ? []
              : await (followUpsPromise ?? suggestFollowUps(query, fullText, chunks, sse.signal));
            sse.send({ type: "done", messageId: assistant?.id, conversationId: conv!.id, title: conv!.title, citations, followUps });
          }
        } catch (err) {
          // 断开/超时导致的收尾不再上报（没有客户端能收到 error 帧）。
          if (stopped()) return;
          // Failures are classified before reaching the client: a quota/auth
          // problem must not read as "please retry" (see lib/chat/errors.ts).
          const failure = classifyChatError(err);
          log.error({ err, code: failure.code, status: failure.status }, "[chat] stream error");
          // P6-1: error reporting + trace finalization (status 500). `end` is
          // idempotent, so the finally below cannot overwrite this status.
          reportError(err, { source: opts.endpoint, context: `conv ${conv!.id} code ${failure.code}` });
          trace.end(500, err);
          sse.send({ type: "error", code: failure.code, message: failure.message });
        } finally {
          // P6-1: the trace covers the full SSE lifetime - finalize here.
          trace.end(200);
          sse.close();
        }
      },
      {
        // 统一空闲超时口径：连续这么久没有任何 token/业务帧才收尾，与总时长无关。
        timeoutMs: resolveSseIdleTimeoutMs("CHAT_STREAM_TIMEOUT_SECONDS"),
        onTimeout: (sse) => {
          idleTimedOut = true;
          log.warn({ conversationId: conv!.id }, "[chat] stream idle timeout");
          // 收尾复用既有 error 事件与既有 code 词表（不新增事件类型）。
          sse.send({
            type: "error",
            code: "stream_timeout",
            message: "回答生成超时，已结束本次流；可重试。",
          });
          // close() 会 abort sse.signal，上游 LLM fetch 随即中止。
          sse.close();
        },
      }
    );
  };

  // Log the API call if an API key was used.
  if (apiKey) {
    logCall(apiKey.id, opts.endpoint, "POST", 200, Date.now() - startTime);
  }
  return runWithUser(authUser.id, doRag);
}
