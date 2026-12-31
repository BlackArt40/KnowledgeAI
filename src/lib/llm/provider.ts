// ---------------------------------------------------------------------------
// LLM Provider - OpenAI-compatible chat + embeddings via the Vercel AI SDK
// (`ai` + `@ai-sdk/openai`). Graceful fallback to local implementations when
// no provider is configured.
//
// Resolution order:
//   1. User-configured model in models store (enabled)  ← runtime config
//   2. Environment variables (OPENAI_API_KEY etc.)       ← deploy-time config
//   3. Local hash embeddings + extractive generation     ← demo mode
// ---------------------------------------------------------------------------

import { generateText, streamText, embed, embedMany, type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { embed as localEmbed, cosine } from "@/lib/llm/embeddings";
import { getCurrentUserId } from "@/lib/models/context";
import { recordLlm } from "@/lib/observability/metrics";
import { traceBegin, traceEnd } from "@/lib/observability/trace";
import { log, redactText } from "@/lib/observability/log";
import type { ChatMessage, ChatOptions } from "./types";
import {
  LlmCircuitOpenError,
  acquireLlmConcurrency,
  assertLlmBudget,
  beginBreakerCall,
  breakerSuccess,
  computeRetryDelayMs,
  createAttemptControl,
  getLlmGovernanceConfig,
  isLlmBudgetExceededError,
  isRetryableLlmError,
  recordBreakerFailure,
  recordLlmBudgetUsage,
  releaseBreakerProbe,
  shouldTryFallbackModel,
  sleepWithAbort,
  throwIfAborted,
  type LlmGovernanceConfig,
} from "./governance";

// Map ChatMessage (with optional base64 images) to the AI SDK message
// format - a user message with images becomes a content array of text +
// image parts (vision models only when a real LLM is configured). The SDK
// converts the data-URL to the provider's wire format.
type WirePart = { type: "text"; text: string } | { type: "image"; image: string };

function noop(): void {}

function wireMessages(messages: ChatMessage[]): ModelMessage[] {
  return messages.map((m) => {
    if (m.images && m.images.length > 0) {
      const parts: WirePart[] = [
        { type: "text", text: m.content },
        ...m.images.map((img) => ({
          type: "image" as const,
          image: `data:${img.mime};base64,${img.data}`,
        })),
      ];
      return { role: m.role, content: parts } as ModelMessage;
    }
    return { role: m.role, content: m.content } as ModelMessage;
  });
}

interface ResolvedConfig {
  apiKey: string;
  baseUrl: string;
  chatModel: string;
  embeddingModel: string;
  label: string;
}

/** AI SDK OpenAI-compatible provider bound to a resolved config. */
function openai(cfg: ResolvedConfig) {
  return createOpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl });
}

/** Resolve the EMBEDDING config: environment only, never per-user.
 *  Embeddings must be identical at index time and query time. Indexing has no
 *  user context, so embeddings cannot follow the per-request user model —
 *  otherwise query vectors and document vectors would live in different spaces
 *  and retrieval would silently return nothing / garbage. */
async function resolveEmbeddingConfig(): Promise<ResolvedConfig | null> {
  if (process.env.OPENAI_API_KEY) {
    return {
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
      chatModel: process.env.CHAT_MODEL || "gpt-4o-mini",
      embeddingModel: process.env.EMBEDDING_MODEL || "text-embedding-3-small",
      label: `${process.env.EMBEDDING_MODEL || "text-embedding-3-small"} (OpenAI)`,
    };
  }
  return null;
}

/** Resolve the CHAT (generation) config: per-user model -> env -> null (demo).
 *  Only chat generation follows the per-request user context, since each user
 *  may bring their own chat LLM. Embeddings intentionally do NOT use this. */
async function resolveChatConfig(): Promise<ResolvedConfig | null> {
  const userId = getCurrentUserId();
  if (userId) {
    try {
      const { ensureUserModelsFresh, getActiveModelForUser } = await import("@/lib/models/store");
      // Standalone worker.ts never runs hydrateFromDb, so read per-user model
      // configs from DB (short TTL cache + single-flight) instead of trusting
      // an empty local memory store. Demo mode is a no-op inside.
      await ensureUserModelsFresh(userId);
      const active = getActiveModelForUser(userId);
      if (active && active.enabled) {
        // Defense-in-depth: the write paths (create/update/test/fetch-list)
        // validate baseUrl with a full DNS check, but a row persisted before
        // that guard existed is never re-validated. A DNS-free precheck here
        // rejects the cheap high-signal cases (non-http(s), cloud metadata,
        // private IP literals) on every turn without adding a lookup; an
        // unsafe config is skipped so generation falls back to env / local
        // instead of leaking an internal response.
        const { modelBaseUrlPrecheck } = await import("@/lib/security/ssrf");
        const precheck = modelBaseUrlPrecheck(active.baseUrl);
        if (!precheck.ok) {
          log.warn(
            { userId, modelId: active.id, reason: precheck.reason },
            "[llm] 跳过不安全的用户模型 baseUrl"
          );
        } else {
          return {
            apiKey: active.apiKey,
            baseUrl: active.baseUrl.replace(/\/$/, ""),
            chatModel: active.chatModel,
            embeddingModel: active.embeddingModel || "text-embedding-3-small",
            label: `${active.chatModel} (${active.providerName})`,
          };
        }
      }
    } catch (err) {
      log.warn({ err, userId }, "[llm] 用户模型配置解析失败，回退环境变量配置");
    }
  }

  if (process.env.OPENAI_API_KEY) {
    return {
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
      chatModel: process.env.CHAT_MODEL || "gpt-4o-mini",
      embeddingModel: process.env.EMBEDDING_MODEL || "text-embedding-3-small",
      label: `${process.env.CHAT_MODEL || "gpt-4o-mini"} (OpenAI)`,
    };
  }

  return null;
}

/** Whether a real LLM provider is configured (user model or env). */
export async function isLLMEnabled(): Promise<boolean> {
  return (await resolveChatConfig()) !== null;
}

export async function chatModel(): Promise<string> {
  return (await resolveChatConfig())?.chatModel ?? "local";
}

export async function embeddingModel(): Promise<string> {
  return (await resolveEmbeddingConfig())?.embeddingModel ?? "local";
}

export async function llmLabel(): Promise<string> {
  return (await resolveChatConfig())?.label ?? "本地抽取式（演示模式）";
}

// ── Embeddings ──────────────────────────────────────────────────────────

export async function embedText(text: string): Promise<Float32Array> {
  const cfg = await resolveEmbeddingConfig();
  if (!cfg || !cfg.embeddingModel || cfg.embeddingModel === "local") return localEmbed(text);

  const span = beginLlmSpan("llm.embed", cfg.embeddingModel);
  span.ctx.chars = text.length;
  try {
    const { embedding } = await embed({
      model: openai(cfg).embedding(cfg.embeddingModel),
      value: text,
    });
    return new Float32Array(embedding);
  } catch (err) {
    span.ctx.error = err;
    log.error({ err, detail: redactText((err as { responseBody?: string }).responseBody ?? "") }, "[llm] embedding failed");
    return localEmbed(text); // graceful fallback
  } finally {
    span.finish();
  }
}

export async function embedBatch(texts: string[]): Promise<Float32Array[]> {
  const cfg = await resolveEmbeddingConfig();
  if (!cfg || !cfg.embeddingModel || cfg.embeddingModel === "local") return texts.map((t) => localEmbed(t));

  const span = beginLlmSpan("llm.embed.batch", cfg.embeddingModel, { n: texts.length });
  span.ctx.chars = texts.join("").length;
  try {
    const { embeddings } = await embedMany({
      model: openai(cfg).embedding(cfg.embeddingModel),
      values: texts,
    });
    return embeddings.map((e) => new Float32Array(e));
  } catch (err) {
    span.ctx.error = err;
    log.error({ err, detail: redactText((err as { responseBody?: string }).responseBody ?? "") }, "[llm] batch embedding failed");
    return texts.map((t) => localEmbed(t));
  } finally {
    span.finish();
  }
}

// ── Chat Completion ─────────────────────────────────────────────────────

interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

/** HTTP/API errors carry a statusCode on the AI SDK error; network errors don't. */
function isHttpError(err: unknown): err is { statusCode: number } {
  return typeof (err as { statusCode?: unknown })?.statusCode === "number";
}

/**
 * Shared LLM-call lifecycle: trace span + timing + usage/error recording.
 * `ctx` accumulates usage/chars/error during the call; `finish()` records the
 * metric and closes the span exactly once (call it in `finally`). Keeps the
 * sync (chatComplete) and streaming (chatStream) paths from duplicating the
 * same bookkeeping.
 */
interface LlmSpan {
  ctx: { usage: LlmUsage | undefined; chars: number; error: unknown };
  finish: () => void;
}

function beginLlmSpan(spanName: string, model: string, meta: Record<string, unknown> = {}): LlmSpan {
  const span = traceBegin(spanName, "llm", { model, ...meta });
  const start = Date.now();
  const ctx: LlmSpan["ctx"] = { usage: undefined, chars: 0, error: undefined };
  return {
    ctx,
    finish: () => {
      const error = ctx.error;
      recordLlm({
        model,
        durationMs: Date.now() - start,
        promptTokens: ctx.usage?.prompt_tokens,
        completionTokens: ctx.usage?.completion_tokens,
        chars: ctx.chars,
        error: !!error,
      });
      traceEnd(span, error);
    },
  };
}

function candidateConfigs(cfg: ResolvedConfig, gov: LlmGovernanceConfig) {
  const list = [
    {
      cfg,
      key: `${cfg.baseUrl}|${cfg.chatModel}`,
      maxAttempts: gov.maxRetries + 1,
    },
  ];
  if (gov.fallbackModel && gov.fallbackModel !== cfg.chatModel) {
    list.push({
      cfg: { ...cfg, chatModel: gov.fallbackModel, label: gov.fallbackModel },
      key: `${cfg.baseUrl}|${gov.fallbackModel}`,
      maxAttempts: 1, // fallback is tried once per logical operation
    });
  }
  return list;
}

async function runCompleteCandidate(
  cfg: ResolvedConfig,
  wire: ModelMessage[],
  promptChars: number,
  opts: ChatOptions | undefined,
  maxAttempts: number,
  gov: LlmGovernanceConfig,
  userKey: string,
  span: LlmSpan
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(opts?.signal);
    assertLlmBudget(userKey);
    const control = createAttemptControl(opts?.signal, gov.timeoutMs);
    try {
      const pending = generateText({
        model: openai(cfg).chat(cfg.chatModel),
        messages: wire,
        temperature: opts?.temperature ?? 0.3,
        maxOutputTokens: opts?.maxTokens,
        maxRetries: 0, // governance owns retries; never let SDK bypass budget/breaker
        // Linked per-attempt timeout signal (caller abort also forwards to it).
        abortSignal: control.signal,
        // generator.ts passes the system prompt as the first message
        allowSystemInMessages: true,
      });
      const result = await control.race(pending);
      throwIfAborted(opts?.signal);
      const text = result.text;
      recordLlmBudgetUsage(
        userKey,
        { promptTokens: result.usage?.inputTokens, completionTokens: result.usage?.outputTokens },
        promptChars,
        text.length
      );
      span.ctx.usage = {
        prompt_tokens: result.usage?.inputTokens,
        completion_tokens: result.usage?.outputTokens,
      };
      span.ctx.chars = text.length;
      return text;
    } catch (err) {
      let failure: unknown = err;
      if (opts?.signal?.aborted) failure = opts.signal.reason ?? err;
      else if (control.timedOut()) failure = control.timeoutError;
      if (opts?.signal?.aborted || !isRetryableLlmError(failure) || attempt >= maxAttempts - 1) {
        throw failure;
      }
      await sleepWithAbort(computeRetryDelayMs(attempt, failure, gov.retryBaseDelayMs), opts?.signal);
    } finally {
      control.dispose();
    }
  }
}

export async function chatComplete(
  messages: ChatMessage[],
  opts?: ChatOptions
): Promise<string> {
  const cfg = await resolveChatConfig();
  const span = beginLlmSpan("llm.chat", cfg?.chatModel ?? "demo");
  try {
    if (!cfg) return ""; // demo mode: no semaphore/budget/breaker (recorded as demo call)
    const userKey = getCurrentUserId() ?? "anonymous";
    assertLlmBudget(userKey);
    const release = await acquireLlmConcurrency(userKey, opts?.signal);
    try {
      const gov = getLlmGovernanceConfig();
      const wire = wireMessages(messages);
      const promptChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      const candidates = candidateConfigs(cfg, gov);
      let lastFailure: unknown;
      for (let ci = 0; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        if (ci > 0 && !shouldTryFallbackModel(lastFailure, false)) break;
        const permit = beginBreakerCall(cand.key);
        if (permit === "denied") {
          // Keep an earlier primary HTTP error so graceful "" still applies.
          if (ci === 0) lastFailure = new LlmCircuitOpenError(cand.key);
          continue;
        }
        try {
          const text = await runCompleteCandidate(
            cand.cfg, wire, promptChars, opts, cand.maxAttempts, gov, userKey, span
          );
          breakerSuccess(cand.key);
          return text;
        } catch (err) {
          lastFailure = err;
          if (opts?.signal?.aborted || isLlmBudgetExceededError(err)) throw err;
          recordBreakerFailure(cand.key, err);
        } finally {
          releaseBreakerProbe(cand.key);
        }
      }
      span.ctx.error = lastFailure;
      if (isHttpError(lastFailure)) {
        log.error({ status: lastFailure.statusCode, detail: redactText((lastFailure as { responseBody?: string }).responseBody ?? "") }, "[llm] chat failed");
        return ""; // graceful HTTP degradation preserved after retries + fallback
      }
      throw lastFailure; // timeout / non-HTTP terminal / budget / circuit-open throws
    } finally {
      release();
    }
  } catch (err) {
    span.ctx.error = err;
    throw err;
  } finally {
    span.finish();
  }
}

export async function* chatStream(
  messages: ChatMessage[],
  opts?: ChatOptions
): AsyncGenerator<string> {
  const cfg = await resolveChatConfig();
  const span = beginLlmSpan("llm.chat.stream", cfg?.chatModel ?? "demo");
  try {
    if (!cfg) return;
    const userKey = getCurrentUserId() ?? "anonymous";
    assertLlmBudget(userKey);
    // Permit held across pre-first-token retries and for the whole stream life;
    // released on completion, error, AND consumer early return (SSE cancel).
    const release = await acquireLlmConcurrency(userKey, opts?.signal);
    try {
      const gov = getLlmGovernanceConfig();
      const wire = wireMessages(messages);
      const promptChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      const candidates = candidateConfigs(cfg, gov);
      let yieldedCount = 0;
      let lastFailure: unknown;
      for (let ci = 0; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        // Hard rule: NEVER re-issue or fall back after the first yielded delta.
        if (ci > 0 && !shouldTryFallbackModel(lastFailure, yieldedCount > 0)) break;
        const permit = beginBreakerCall(cand.key);
        if (permit === "denied") {
          lastFailure = new LlmCircuitOpenError(cand.key);
          continue;
        }
        try {
          for (let attempt = 0; ; attempt++) {
            throwIfAborted(opts?.signal);
            assertLlmBudget(userKey);
            const control = createAttemptControl(opts?.signal, gov.streamFirstTokenTimeoutMs);
            let attemptError: unknown;
            let completed = false;
            let failure: unknown;
            try {
              const result = streamText({
                model: openai(cand.cfg).chat(cand.cfg.chatModel),
                messages: wire,
                temperature: opts?.temperature ?? 0.3,
                maxOutputTokens: opts?.maxTokens,
                maxRetries: 0,
                allowSystemInMessages: true,
                // First-token deadline signal; timer is stopped once first delta
                // arrives so long healthy streams are never cut mid-flight.
                abortSignal: control.signal,
                onError: ({ error }: { error: unknown }) => {
                  attemptError = error;
                },
              });
              // Prevent unhandled rejection of `usage` when textStream fails first.
              const usagePromise = Promise.resolve(result.usage);
              void usagePromise.catch(noop);
              const iterator = result.textStream[Symbol.asyncIterator]();
              try {
                while (true) {
                  // race() stays linked to caller abort; timer stops after first delta.
                  const step = await control.race(iterator.next());
                  control.stopTimer(); // idempotent; first delta or stream end disarms deadline
                  if (step.done) break;
                  yieldedCount++;
                  span.ctx.chars += step.value.length;
                  yield step.value;
                }
                const u = await control.race(usagePromise);
                // Prefer onError's provider error over generic usage rejection.
                if (attemptError !== undefined) throw attemptError;
                recordLlmBudgetUsage(
                  userKey,
                  { promptTokens: u?.inputTokens, completionTokens: u?.outputTokens },
                  promptChars,
                  span.ctx.chars
                );
                span.ctx.usage = { prompt_tokens: u?.inputTokens, completion_tokens: u?.outputTokens };
                completed = true;
                breakerSuccess(cand.key);
                return;
              } finally {
                if (!completed) {
                  control.abortLocal();
                  // Never await iterator.return(): an inner generator stuck on a
                  // non-abortable await would block cleanup forever. Upstream fetch
                  // is already cancelled via control.signal.
                  try {
                    void Promise.resolve(iterator.return?.()).catch(noop);
                  } catch { /* ignore sync cleanup errors */ }
                }
              }
            } catch (err) {
              if (opts?.signal?.aborted) failure = opts.signal.reason ?? err;
              else if (control.timedOut()) failure = control.timeoutError;
              else failure = attemptError !== undefined ? attemptError : err;
              lastFailure = failure;
            } finally {
              control.dispose();
            }
            if (opts?.signal?.aborted) throw failure;
            const canRetry =
              yieldedCount === 0 &&
              !isLlmBudgetExceededError(failure) &&
              isRetryableLlmError(failure) &&
              attempt < cand.maxAttempts - 1;
            if (!canRetry) break;
            await sleepWithAbort(computeRetryDelayMs(attempt, failure, gov.retryBaseDelayMs), opts?.signal);
          }
          recordBreakerFailure(cand.key, lastFailure);
        } finally {
          releaseBreakerProbe(cand.key);
        }
      }
      throw lastFailure;
    } finally {
      release();
    }
  } catch (err) {
    span.ctx.error = err;
    if (isHttpError(err)) {
      log.error(
        { status: err.statusCode, detail: redactText((err as { responseBody?: string }).responseBody ?? "") },
        "[llm] chat stream failed"
      );
    }
    // Streaming never swallows provider errors into an empty normal completion.
    throw err;
  } finally {
    span.finish();
  }
}

export { cosine };
