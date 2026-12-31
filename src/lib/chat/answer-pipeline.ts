// ---------------------------------------------------------------------------
// HTTP-independent Q&A pipeline.
//
// `startAnswer()` prepares the conversation (permission, ownership, regenerate
// DB-first delete, history, multimodal query) and returns an async event stream
// (`sources` / `token` / `done` / `error`) consumed by both the SSE route
// (`chat/ask.ts`) and in-process callers such as `askOnce`.
//
// Failure classes:
//   - ChatRequestError: pre-stream rejection (400/403/404/429/503) whose
//     `response` (when set, e.g. rate-limit headers) should be returned as-is.
//   - generation failures: classified, reported and emitted as an `error` event
//     (the event's `error` field is for trace finalization and is never sent to
//     clients - SSE serialization picks only `type/code/message`).
// ---------------------------------------------------------------------------
import type { ApiErrorCode } from "@kai/shared/errors";
import { getKb, getDocument, listDocuments, canViewDoc } from "@/lib/kb/store";
import type { KnowledgeBase } from "@/lib/kb/types";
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
import type { Conversation } from "@/lib/chat/store";
import { deleteMessageFromDb } from "@/lib/db/persist";
import { recordQa } from "@/lib/usage/store";
import { canAccessKb } from "@/lib/team/store";
import { classifyChatError, type ChatErrorCode } from "@/lib/chat/errors";
import type { RequestUser } from "@/lib/auth/guard";
import { reportError } from "@/lib/observability/errors";
import { log } from "@/lib/observability/log";

/** 追问提示词只取回答前这么多字（与 conversation-context 的 llmFollowUps 对齐）。 */
const FOLLOW_UP_PREVIEW_CHARS = 500;

export interface ImageAttachment {
  mime: string;
  data: string;
}

export interface AnswerSourcesChunk {
  n: number;
  docId: string;
  docName: string;
  chunkIndex: number;
  snippet: string;
  score: number;
  url?: string;
  sourceType?: string;
}

export type AnswerEvent =
  | { type: "sources"; count: number; chunks: AnswerSourcesChunk[] }
  | { type: "token"; text: string }
  | {
      type: "done";
      messageId: string | undefined;
      conversationId: string;
      title: string;
      citations: Citation[];
      followUps: string[];
    }
  | { type: "error"; code: ChatErrorCode; message: string; error: unknown };

/** Pre-stream request rejection (mapped to an HTTP Response by the route). */
export class ChatRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly response?: Response
  ) {
    super(message);
    this.name = "ChatRequestError";
  }
}

export interface StartAnswerInput {
  user: RequestUser;
  kbId: string;
  query: string;
  conversationId?: string;
  regenerate?: boolean;
  temperature?: number;
  topK?: number;
  webSearch?: boolean;
  images?: ImageAttachment[];
  /** Error-report source (endpoint path) used for telemetry. */
  endpoint: string;
  /** Request/stream abort signal; stops consuming tokens and LLM fetch. */
  signal?: AbortSignal;
  /** Skip the per-user rate-limit tier (integration callbacks have their own). */
  skipUserTier?: boolean;
  /** Consumer backpressure probe: true once the SSE client is gone. */
  shouldStop?: () => boolean;
}

export interface AnswerStream {
  conversationId: string;
  events: AsyncGenerator<AnswerEvent>;
}

interface AnswerContext extends StartAnswerInput {
  kb: KnowledgeBase;
  conv: Conversation;
  history: ChatMessage[];
  effectiveQuery: string;
  llmImages?: ImageAttachment[];
}

/**
 * Validate + prepare a question (KB access, rate limits, conversation
 * ownership, regenerate DB-first replacement, history, multimodal query) and
 * return the event stream. Throws ChatRequestError for pre-stream rejections.
 */
export async function startAnswer(input: StartAnswerInput): Promise<AnswerStream> {
  const { user, kbId, query } = input;
  const kb = getKb(kbId);
  if (!kb) throw new ChatRequestError(404, "not_found", "知识库不存在");
  if (!canAccessKb(user, kb)) {
    throw new ChatRequestError(403, "forbidden", "无权访问该知识库");
  }

  // Chat routes are skipped by the proxy (SSE), so enforce the user + KB
  // tiers here. Checked after auth/permission so invalid requests don't burn quota.
  if (!input.skipUserTier) {
    const userRl = await rateLimit(`user:${user.id}`, getRateLimitLimits().base);
    if (!userRl.allowed) {
      const res = rateLimitResponse(userRl, "user");
      throw new ChatRequestError(429, "rate_limited", "请求过于频繁，请稍后再试", res);
    }
  }
  const kbRl = await kbRateLimit(kbId);
  if (!kbRl.allowed) {
    const res = rateLimitResponse(kbRl, "kb");
    throw new ChatRequestError(429, "rate_limited", "请求过于频繁，请稍后再试", res);
  }

  // ConversationId ownership check - never let a caller read / write another
  // user's private conversation (history leak / foreign message injection /
  // deleting other users' answers via regenerate).
  let conv = input.conversationId ? getConversation(input.conversationId) : undefined;
  if (conv) {
    const isOwner = conv.userId === user.id && conv.workspaceId === user.workspaceId;
    if (!isOwner) {
      // Shared conversations are accessible via KB permissions - but only
      // within the caller's workspace and for the KB being queried.
      const sharedOk =
        !!conv.shared &&
        conv.kbId === kbId &&
        conv.workspaceId === user.workspaceId &&
        canAccessKb(user, kb);
      if (!sharedOk) {
        throw new ChatRequestError(403, "forbidden", "无权访问该会话");
      }
    } else if (conv.kbId !== kbId) {
      throw new ChatRequestError(400, "bad_request", "会话与知识库不匹配");
    }
  }
  if (!conv) conv = createConversation(kbId, query.slice(0, 24), user.id, user.workspaceId);

  // Regenerate - drop the previous assistant answer (DB first, then memory) so
  // it does not leak into the new generation's history, and skip adding another
  // user message (the question is already in history).
  let regenReplaced = false;
  if (input.regenerate) {
    // Shared conversations are collaborative views for non-owners (they may
    // append messages), but regenerate deletes the last answer - owner only.
    if (conv.userId !== user.id) {
      throw new ChatRequestError(403, "forbidden", "无权重新生成共享会话的回答");
    }
    const last = conv.messages[conv.messages.length - 1];
    if (last && last.role === "assistant") {
      const persisted = await deleteMessageFromDb(last.id);
      if (!persisted) {
        throw new ChatRequestError(503, "service_unavailable", "重新生成失败，请稍后重试");
      }
    }
    const removed = popLastAssistantMessage(conv.id);
    if (removed) {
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

  // Multimodal - describe uploaded images in demo mode (no real LLM), or pass
  // them through as content parts when a provider is configured.
  const images = (input.images ?? []).slice(0, 4);
  let effectiveQuery = query;
  let llmImages: ImageAttachment[] | undefined;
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

  const ctx: AnswerContext = { ...input, kb, conv, history, effectiveQuery, llmImages };
  return { conversationId: conv.id, events: generateAnswerEvents(ctx) };
}

async function* generateAnswerEvents(ctx: AnswerContext): AsyncGenerator<AnswerEvent> {
  const { user, kb, conv, history, effectiveQuery, query } = ctx;
  try {
    const topK = Math.min(Math.max(ctx.topK ?? kb.settings.topK, 1), 20);
    // 权限前置：在 retrieve（内部含候选截断与第三方 LLM rerank）之前算出可见文档集合，
    // 使私有文档正文不进入重排请求，也不挤占 topK。下方后置 canViewDoc 过滤保留作纵深防御。
    const visibleDocIds = new Set(
      listDocuments(kb.id)
        .filter((d) => canViewDoc(kb, d, user.id, user.workspaceId))
        .map((d) => d.id)
    );
    let chunks: RetrievedChunk[] = await retrieve(ctx.kbId, effectiveQuery, topK, visibleDocIds);
    // GraphRAG - opt-in entity expansion re-ranks semantically related chunks (default OFF on mainline).
    if (kb.settings.graphRag === true) {
      try {
        const { graphRankChunks } = await import("@/lib/knowledge-graph/graph-rag");
        chunks = graphRankChunks(ctx.kbId, query, chunks).chunks;
      } catch (err) {
        log.warn({ err }, "[chat] graphRag skipped");
      }
    }
    // Negative-feedback loop - down-weight chunks cited by a disliked answer
    // in THIS conversation so later retrievals rank poor sources lower.
    const downvoted = new Set<string>();
    for (const m of conv.messages) {
      if (m.role === "assistant" && m.feedback === "down") {
        for (const c of m.citations ?? []) downvoted.add(c.docId);
      }
    }
    if (downvoted.size > 0) {
      chunks = chunks
        .map((c) => (downvoted.has(c.docId) ? { ...c, score: c.score * 0.4 } : c))
        .sort((a, b) => b.score - a.score);
    }
    // Document-level visibility must reuse canViewDoc (owner/private/doc grant/
    // KB member role/workspace boundary); missing docs fail closed.
    const docVisibility = new Map<string, boolean>();
    chunks = chunks.filter((c) => {
      let visible = docVisibility.get(c.docId);
      if (visible === undefined) {
        const doc = getDocument(c.docId);
        visible = !!doc && canViewDoc(kb, doc, user.id, user.workspaceId);
        docVisibility.set(c.docId, visible);
      }
      return visible;
    });
    // Optional web search results are appended after the doc filter (no docId).
    if (ctx.webSearch) {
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
      }));
      chunks = [...chunks, ...webChunks];
    }

    // Send chunk metadata upfront so the client can render citation chips
    // during streaming (before the final `done` event).
    yield {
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
      })),
    };

    let fullText = "";
    let citations: Citation[] = [];
    // Follow-ups only need the first 500 chars, so start generation in parallel
    // once enough text is streamed (short answers still generate after the stream).
    let followUpsPromise: Promise<string[]> | null = null;

    const gen = generateStream(
      effectiveQuery,
      chunks,
      history,
      ctx.temperature ?? 0.3,
      ctx.llmImages,
      ctx.signal
    );
    let result;
    while (true) {
      if (ctx.signal?.aborted || ctx.shouldStop?.()) break;
      const { value, done } = await gen.next();
      if (done) {
        result = value;
        break;
      }
      if (value.type === "token" && value.text) {
        fullText += value.text;
        yield { type: "token", text: value.text };
        if (!followUpsPromise && fullText.length >= FOLLOW_UP_PREVIEW_CHARS) {
          followUpsPromise = suggestFollowUps(query, fullText, chunks);
        }
      }
    }
    if (result) citations = result.citations;

    // An empty stream is a failure, not an answer: persisting it would create a
    // blank bubble and count the question against billing. (Client aborts keep
    // the partial text the user already saw.)
    if (!fullText.trim() && !ctx.signal?.aborted) {
      throw new Error("模型未返回内容（empty_response）");
    }

    const assistant = addMessage(conv.id, { role: "assistant", content: fullText, citations });
    // Count this answered question against the current user's + workspace's meters.
    recordQa(user.id, user.workspaceId);
    const followUps = await (followUpsPromise ?? suggestFollowUps(query, fullText, chunks));
    yield {
      type: "done",
      messageId: assistant?.id,
      conversationId: conv.id,
      title: conv.title,
      citations,
      followUps,
    };
  } catch (err) {
    // Failures are classified before reaching the client: a quota/auth problem
    // must not read as "please retry" (see lib/chat/errors.ts).
    const failure = classifyChatError(err);
    log.error({ err, code: failure.code, status: failure.status }, "[chat] stream error");
    reportError(err, { source: ctx.endpoint, context: `conv ${conv.id} code ${failure.code}` });
    yield { type: "error", code: failure.code, message: failure.message, error: err };
  }
}
