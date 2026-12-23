// ---------------------------------------------------------------------------
// AskOnce - non-streaming Q&A used by integration callbacks (bots).
//
// Consumes the shared in-process answer pipeline directly (same permissions,
// RAG, negative feedback, billing and KB-tier logic as /api/chat) and collects
// the full answer text. No HTTP Request/Response is constructed; the per-user
// tier is skipped because the caller already enforced its integration tier.
// ---------------------------------------------------------------------------

import {
  ChatRequestError,
  startAnswer,
  type AnswerEvent,
} from "@/lib/chat/answer-pipeline";
import { classifyChatError } from "@/lib/chat/errors";
import type { ChatRequestOptions } from "@/lib/chat/ask";
import type { RequestUser } from "@/lib/auth/guard";
import type { ApiTraceHandle } from "@/lib/observability/trace";

export interface AskOnceResult {
  answer: string;
  citations: { docName: string; snippet: string; url?: string; sourceType?: string }[];
  error: string | null;
}

/** Run one Q&A as `user` against `kbId` and collect the full streamed answer. */
export async function askOnce(
  user: RequestUser,
  kbId: string,
  query: string,
  opts: Partial<ChatRequestOptions> & { trace?: ApiTraceHandle } = {}
): Promise<AskOnceResult> {
  try {
    const stream = await startAnswer({
      user,
      kbId,
      query: query.trim(),
      endpoint: opts.endpoint ?? "/api/integrations/bot",
      skipUserTier: true,
    });

    let answer = "";
    let citations: AskOnceResult["citations"] = [];
    let error: string | null = null;

    for await (const event of stream.events as AsyncGenerator<AnswerEvent>) {
      if (event.type === "token") {
        answer += event.text;
      } else if (event.type === "done") {
        citations = event.citations ?? [];
      } else if (event.type === "error") {
        error = event.message ?? "问答失败";
      }
    }
    return { answer: answer.trim(), citations, error };
  } catch (err) {
    const message =
      err instanceof ChatRequestError ? err.message : classifyChatError(err).message;
    return { answer: "", citations: [], error: message };
  }
}
