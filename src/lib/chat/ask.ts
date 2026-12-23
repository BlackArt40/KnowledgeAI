// ---------------------------------------------------------------------------
// HTTP adapter for the Q&A pipeline.
//
// Responsibilities kept here: auth resolution, body parsing/validation,
// API-key call logging, SSE framing + trace finalization. Conversation
// rules, rate limits, retrieval, generation and billing live in the
// HTTP-independent `answer-pipeline.ts` (also used by bot `askOnce`).
//
// SSE events (asserted by tests - do not rename):
//   sources / token / done / error
// `error` also carries a machine-readable `code` (upstream_quota / upstream_auth
// / upstream_timeout / empty_response / internal) so the client can tell "retry"
// apart from "the provider key is dead"; see lib/chat/errors.ts.
// ---------------------------------------------------------------------------

import { AskRequest, type AskInput } from "@kai/shared/contracts/chat";
import { parseBody } from "@/lib/http/body";
import { apiError } from "@/lib/http/errors";
import { resolveAuth, type RequestUser } from "@/lib/auth/guard";
import { runWithUser } from "@/lib/models/context";
import { createSseResponse } from "@/lib/sse-produce";
import { logCall } from "@/lib/api-keys/store";
import type { ApiKey } from "@/lib/api-keys/types";
import type { ApiTraceHandle } from "@/lib/observability/trace";
import { ChatRequestError, startAnswer } from "@/lib/chat/answer-pipeline";

export type ChatRequestBody = AskInput;

export interface ChatRequestOptions {
  /** Endpoint path recorded in the API-key call log. */
  endpoint: string;
  /** Only the versioned public API accepts scoped API keys. */
  allowApiKey?: boolean;
  /** Pre-authenticated user (integration callbacks such as bots, or a route
   *  that already called `authorize()`): skip request-level auth resolution. */
  user?: RequestUser;
  /** API key validated by the caller's `authorize()` (for the call log). */
  apiKey?: ApiKey | null;
  /** Skip the per-user rate-limit tier (integration callbacks are already
   *  limited by their own integration tier - the KB tier still applies). */
  skipUserTier?: boolean;
}

/** POST /api/chat  ->  text/event-stream. */
export async function handleChatRequest(
  req: Request,
  trace: ApiTraceHandle,
  opts: ChatRequestOptions
): Promise<Response> {
  // Finalize the trace on early-exit paths (SSE autoEnd is disabled - the
  // stream's finally below finalizes instead).
  const early = (res: Response): Response => {
    trace.end(res.status);
    return res;
  };
  const startTime = Date.now();
  let authUser: RequestUser;
  let apiKey: ApiKey | null = null;
  if (opts.user) {
    authUser = opts.user;
    apiKey = opts.apiKey ?? null;
  } else {
    const resolved = await resolveAuth(req, { allowApiKey: opts.allowApiKey === true });
    if (!resolved.ok) return early(resolved.error);
    authUser = resolved.auth.user;
    apiKey = resolved.auth.apiKey;
  }

  // 注意：400（body 校验）先于 KB 404/403——kbId 只能从 body 解析出来，鉴权
  // 必须先拿到 kbId 才能判断。规范语义是「保持各 route 原有权限判断优先级」，不是机械地全站先 403 后 400。
  const parsed = await parseBody(req, AskRequest);
  if (!parsed.ok) return early(parsed.response);
  const body: ChatRequestBody = parsed.data;

  let clientAlive = true;
  try {
    return await runWithUser(authUser.id, async () => {
      const stream = await startAnswer({
        user: authUser,
        kbId: body.kbId,
        query: body.query.trim(),
        conversationId: body.conversationId,
        regenerate: body.regenerate,
        temperature: body.temperature,
        topK: body.topK,
        webSearch: body.webSearch,
        images: body.images,
        endpoint: opts.endpoint,
        signal: req.signal,
        skipUserTier: opts.skipUserTier,
        shouldStop: () => !clientAlive,
      });

      // Log the API call if an API key was used.
      if (apiKey) {
        logCall(apiKey.id, opts.endpoint, "POST", 200, Date.now() - startTime);
      }

      return createSseResponse(req, async (sse) => {
        try {
          for await (const ev of stream.events) {
            if (ev.type === "error") {
              // `error` is the internal cause for trace finalization only;
              // never serialize it to the client.
              trace.end(500, ev.error);
              if (clientAlive) {
                sse.send({ type: "error", code: ev.code, message: ev.message });
              }
              continue;
            }
            if (ev.type === "token") {
              if (!clientAlive) continue;
              if (!sse.send({ type: "token", text: ev.text })) clientAlive = false;
              continue;
            }
            if (clientAlive) sse.send(ev);
          }
        } finally {
          // The trace covers the full SSE lifetime - finalize here.
          trace.end(200);
          sse.close();
        }
      });
    });
  } catch (err) {
    if (err instanceof ChatRequestError) {
      return early(err.response ?? apiError(err.status, err.code, err.message));
    }
    throw err;
  }
}
