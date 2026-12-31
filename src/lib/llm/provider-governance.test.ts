// Governance tests for llm/provider + llm/governance: timeout, retry+jitter,
// fallback, circuit breaker, concurrency gates, streaming no-retry-after-token,
// and token/cost budgets. `ai` and `@ai-sdk/openai` are mocked at the seam.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateText, streamText } from "ai";
import { chatComplete, chatStream } from "./provider";
import {
  computeRetryDelayMs,
  createAttemptControl,
  getLlmGovernanceConfig,
  isRetryableLlmError,
} from "./governance";
import { runWithUser } from "@/lib/models/context";
import { resetMetrics, getMetricsSnapshot } from "@/lib/observability/metrics";
import type { ChatMessage } from "./types";

vi.mock("ai", () => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  embed: vi.fn(),
  embedMany: vi.fn(),
}));

vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: vi.fn(() => ({
    chat: (modelId: string) => ({ provider: "openai-mock", modelId }),
    embedding: (modelId: string) => ({ provider: "openai-mock-embed", modelId }),
  })),
}));

type MockTextResult = Awaited<ReturnType<typeof generateText>>;
type MockStreamResult = ReturnType<typeof streamText>;

const msg = (content: string): ChatMessage => ({ role: "user", content });

function preRejectedUsage() {
  const p = Promise.reject(new Error("No output generated"));
  void p.catch(() => {});
  return p;
}

function httpErr(status: number, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(`upstream ${status}`), { statusCode: status, ...extra });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockText(text: string, usage = { inputTokens: 10, outputTokens: 5 }) {
  vi.mocked(generateText).mockResolvedValue({ text, usage } as MockTextResult);
}

function textResultStream(deltas: string[], usage = { inputTokens: 3, outputTokens: 2 }) {
  return {
    textStream: (async function* () {
      for (const d of deltas) yield d;
    })(),
    usage: Promise.resolve(usage),
  } as unknown as MockStreamResult;
}

let seq = 0;
function setupEnv(overrides: Record<string, string> = {}) {
  seq += 1;
  const primary = `primary-${seq}`;
  const baseUrl = `https://gov-${seq}.example.com/v1`;
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_BASE_URL", baseUrl);
  vi.stubEnv("CHAT_MODEL", primary);
  vi.stubEnv("LLM_MAX_RETRIES", "2");
  vi.stubEnv("LLM_RETRY_BASE_DELAY_MS", "1");
  vi.stubEnv("LLM_TIMEOUT_MS", "5000");
  vi.stubEnv("LLM_MAX_CONCURRENCY", "32");
  vi.stubEnv("LLM_USER_MAX_CONCURRENCY", "8");
  for (const [k, v] of Object.entries(overrides)) vi.stubEnv(k, v);
  return { primary, baseUrl };
}

function completeModels(): string[] {
  return vi.mocked(generateText).mock.calls.map((c) => (c[0].model as { modelId: string }).modelId);
}

function streamModels(): string[] {
  return vi.mocked(streamText).mock.calls.map((c) => (c[0].model as { modelId: string }).modelId);
}

async function collectStream(opts?: { signal?: AbortSignal }): Promise<string[]> {
  const out: string[] = [];
  for await (const d of chatStream([msg("hi")], opts)) out.push(d);
  return out;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  resetMetrics();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("chatComplete timeout & jitter retry", () => {
  it("retries on per-attempt wall timeout and succeeds without aborting later attempts", async () => {
    setupEnv({ LLM_TIMEOUT_MS: "40", LLM_MAX_RETRIES: "1" });
    const signals: AbortSignal[] = [];
    let calls = 0;
    vi.mocked(generateText).mockImplementation(((opts: { abortSignal?: AbortSignal }) => {
      calls += 1;
      signals.push(opts.abortSignal!);
      if (calls === 1) return new Promise(() => {}); // hangs until aborted/timeout
      return Promise.resolve({ text: "recovered", usage: { inputTokens: 4, outputTokens: 2 } });
    }) as typeof generateText);

    await expect(chatComplete([msg("q")])).resolves.toBe("recovered");
    expect(calls).toBe(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(getMetricsSnapshot().llm).toMatchObject({ calls: 1, errors: 0, promptTokens: 4, completionTokens: 2 });
  });

  it("throws LlmTimeoutError when wall timeout exhausts retries (non-HTTP terminal)", async () => {
    setupEnv({ LLM_TIMEOUT_MS: "25", LLM_MAX_RETRIES: "1" });
    vi.mocked(generateText).mockImplementation((() => new Promise(() => {})) as typeof generateText);
    await expect(chatComplete([msg("q")])).rejects.toMatchObject({
      name: "LlmTimeoutError",
      code: "llm_timeout",
    });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-retryable 4xx (400/401) and preserves graceful '' return", async () => {
    for (const status of [400, 401]) {
      setupEnv({ LLM_MAX_RETRIES: "4" });
      vi.mocked(generateText).mockRejectedValue(httpErr(status));
      vi.mocked(generateText).mockClear();
      await expect(chatComplete([msg("q")])).resolves.toBe("");
      expect(generateText).toHaveBeenCalledTimes(1);
    }
  });

  it("retries 429 up to LLM_MAX_RETRIES then returns '' with one logical error metric", async () => {
    setupEnv({ LLM_MAX_RETRIES: "3", LLM_RETRY_BASE_DELAY_MS: "2" });
    vi.mocked(generateText).mockRejectedValue(httpErr(429));
    await expect(chatComplete([msg("q")])).resolves.toBe("");
    expect(generateText).toHaveBeenCalledTimes(4);
    expect(generateText).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
    expect(getMetricsSnapshot().llm).toMatchObject({ calls: 1, errors: 1 });
  });

  it("retries 500 and network TypeError('fetch failed') then succeeds", async () => {
    setupEnv({ LLM_MAX_RETRIES: "3" });
    vi.mocked(generateText)
      .mockRejectedValueOnce(httpErr(503))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce({ text: "ok-3", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
    await expect(chatComplete([msg("q")])).resolves.toBe("ok-3");
    expect(generateText).toHaveBeenCalledTimes(3);
    expect(getMetricsSnapshot().llm.errors).toBe(0);
  });

  it("honors Retry-After on 429 (bounded) instead of long exponential backoff", async () => {
    setupEnv({ LLM_MAX_RETRIES: "1", LLM_RETRY_BASE_DELAY_MS: "60000" });
    vi.mocked(generateText)
      .mockRejectedValueOnce(httpErr(429, { responseHeaders: { "retry-after": "0.02" } }))
      .mockResolvedValueOnce({ text: "after-retry-after", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
    await expect(chatComplete([msg("q")])).resolves.toBe("after-retry-after");
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("stops immediately when caller aborts during retry backoff (no further attempts)", async () => {
    setupEnv({ LLM_MAX_RETRIES: "3", LLM_RETRY_BASE_DELAY_MS: "5000" });
    vi.spyOn(Math, "random").mockReturnValue(0.99); // ~4950ms backoff window
    vi.mocked(generateText).mockRejectedValue(httpErr(503));
    const controller = new AbortController();
    const reason = new Error("cancelled-by-task");
    const p = chatComplete([msg("q")], { signal: controller.signal });
    const assertion = expect(p).rejects.toBe(reason);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 15)); // enter backoff sleep
    controller.abort(reason);
    await assertion;
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("stops immediately when caller aborts a hung attempt and never retries", async () => {
    setupEnv({ LLM_MAX_RETRIES: "3", LLM_TIMEOUT_MS: "10000" });
    vi.mocked(generateText).mockImplementation((() => new Promise(() => {})) as typeof generateText);
    const controller = new AbortController();
    const reason = new Error("sse-client-gone");
    const p = chatComplete([msg("q")], { signal: controller.signal });
    const assertion = expect(p).rejects.toBe(reason);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    controller.abort(reason);
    await assertion;
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("rejects pre-aborted caller signal without calling SDK", async () => {
    setupEnv();
    const controller = new AbortController();
    const reason = new Error("already-aborted");
    controller.abort(reason);
    await expect(chatComplete([msg("q")], { signal: controller.signal })).rejects.toBe(reason);
    expect(generateText).not.toHaveBeenCalled();
  });
});

describe("fallback model & circuit breaker", () => {
  it("tries fallback model once after primary retries exhaust; both fail HTTP -> ''", async () => {
    const { primary } = setupEnv({ LLM_FALLBACK_MODEL: "fb-model", LLM_MAX_RETRIES: "1" });
    vi.mocked(generateText).mockRejectedValue(httpErr(503));
    await expect(chatComplete([msg("q")])).resolves.toBe("");
    expect(completeModels()).toEqual([primary, primary, "fb-model"]);
  });

  it("succeeds on fallback model after primary retryable failure and resets logical span error", async () => {
    const { primary } = setupEnv({ LLM_FALLBACK_MODEL: "fb-model", LLM_MAX_RETRIES: "1" });
    vi.mocked(generateText).mockImplementation(((opts: { model: { modelId: string } }) =>
      opts.model.modelId === "fb-model"
        ? Promise.resolve({ text: "from-fb", usage: { inputTokens: 2, outputTokens: 1 } })
        : Promise.reject(httpErr(429))) as typeof generateText);
    await expect(chatComplete([msg("q")])).resolves.toBe("from-fb");
    expect(completeModels()).toEqual([primary, primary, "fb-model"]);
    expect(getMetricsSnapshot().llm).toMatchObject({ calls: 1, errors: 0 });
  });

  it("does not fall back on non-HTTP non-retryable errors or when fallback equals primary", async () => {
    const { primary } = setupEnv({ LLM_FALLBACK_MODEL: "fb-model", LLM_MAX_RETRIES: "2" });
    vi.mocked(generateText).mockRejectedValue(new Error("schema validation failed"));
    await expect(chatComplete([msg("q")])).rejects.toThrow("schema validation failed");
    expect(completeModels()).toEqual([primary]);

    setupEnv({ LLM_FALLBACK_MODEL: "fb-model", LLM_MAX_RETRIES: "0" });
    vi.mocked(generateText).mockClear().mockRejectedValue(httpErr(500));
    const sameModel = (process.env.CHAT_MODEL ?? "") as string;
    vi.stubEnv("LLM_FALLBACK_MODEL", sameModel);
    await expect(chatComplete([msg("q")])).resolves.toBe("");
    expect(completeModels()).toEqual([sameModel]);
  });

  it("opens breaker after consecutive threshold failures, rejects in cooldown, half-open probe recovers", async () => {
    const { primary } = setupEnv({
      LLM_MAX_RETRIES: "0",
      LLM_BREAKER_FAILURE_THRESHOLD: "2",
      LLM_BREAKER_COOLDOWN_MS: "1000",
    });
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(generateText).mockRejectedValue(httpErr(502));

    await expect(chatComplete([msg("1")])).resolves.toBe("");
    await expect(chatComplete([msg("2")])).resolves.toBe("");
    expect(generateText).toHaveBeenCalledTimes(2);

    // Cooldown: fail fast, no upstream call.
    await expect(chatComplete([msg("3")])).rejects.toMatchObject({
      name: "LlmCircuitOpenError",
      code: "llm_circuit_open",
    });
    expect(generateText).toHaveBeenCalledTimes(2);

    now += 1001; // cooldown elapsed -> half-open probe
    mockText("probe-ok");
    await expect(chatComplete([msg("probe")])).resolves.toBe("probe-ok");
    await expect(chatComplete([msg("normal")])).resolves.toBe("probe-ok");
    expect(completeModels()).toEqual([primary, primary, primary, primary]);
  });

  it("re-opens breaker when half-open probe fails, and concurrent calls during probe go to fallback", async () => {
    const { primary } = setupEnv({
      LLM_MAX_RETRIES: "0",
      LLM_BREAKER_FAILURE_THRESHOLD: "1",
      LLM_BREAKER_COOLDOWN_MS: "1000",
      LLM_FALLBACK_MODEL: "fb-ho",
    });
    let now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(generateText).mockRejectedValue(httpErr(503));
    await expect(chatComplete([msg("open")])).resolves.toBe(""); // breaker open now

    now += 1001;
    // Half-open probe that hangs until we settle it:
    const gateDef = deferred<MockTextResult>();
    vi.mocked(generateText).mockReset();
    vi.mocked(generateText).mockImplementation(((opts: { model: { modelId: string } }) => {
      if (opts.model.modelId === primary) return gateDef.promise;
      return Promise.resolve({ text: `fb-answer`, usage: { inputTokens: 1, outputTokens: 1 } });
    }) as typeof generateText);
    const probePromise = chatComplete([msg("probe")]);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));

    // Concurrent call while probe in flight: primary breaker denied -> fallback model.
    await expect(chatComplete([msg("concurrent")])).resolves.toBe("fb-answer");
    expect(completeModels()).toEqual([primary, "fb-ho"]);

    gateDef.resolve({ text: "probe-ok", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
    await expect(probePromise).resolves.toBe("probe-ok"); // probe success closes breaker

    // Re-open once closed breaker fails again:
    vi.mocked(generateText).mockRejectedValue(httpErr(503));
    await expect(chatComplete([msg("fail-again")])).resolves.toBe("");
    await expect(chatComplete([msg("cooldown-again")])).rejects.toMatchObject({ code: "llm_circuit_open" });
  });

  it("half-open probe failure re-opens cooldown immediately", async () => {
    setupEnv({
      LLM_MAX_RETRIES: "0",
      LLM_BREAKER_FAILURE_THRESHOLD: "1",
      LLM_BREAKER_COOLDOWN_MS: "500",
    });
    let now = 5_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(generateText).mockRejectedValue(httpErr(503));
    await chatComplete([msg("a")]); // opens
    now += 501;
    await expect(chatComplete([msg("probe-fail")])).resolves.toBe(""); // probe fails HTTP -> ""
    now += 100; // still inside re-opened cooldown (500ms)
    await expect(chatComplete([msg("denied")])).rejects.toMatchObject({ code: "llm_circuit_open" });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("caller abort on half-open probe releases probe slot so later calls can probe again", async () => {
    setupEnv({
      LLM_MAX_RETRIES: "0",
      LLM_BREAKER_FAILURE_THRESHOLD: "1",
      LLM_BREAKER_COOLDOWN_MS: "1000",
    });
    let now = 7_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(generateText).mockRejectedValueOnce(httpErr(503));
    await chatComplete([msg("open")]);
    now += 1001;

    vi.mocked(generateText).mockImplementationOnce((() => new Promise(() => {})) as typeof generateText);
    const c = new AbortController();
    const probe = chatComplete([msg("p")], { signal: c.signal });
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(2));
    c.abort();
    await expect(probe).rejects.toBeDefined();

    mockText("next-probe-ok");
    await expect(chatComplete([msg("p2")])).resolves.toBe("next-probe-ok");
  });

  it("does not count client 4xx toward breaker opening", async () => {
    setupEnv({ LLM_MAX_RETRIES: "0", LLM_BREAKER_FAILURE_THRESHOLD: "2" });
    vi.mocked(generateText).mockRejectedValue(httpErr(401));
    for (let i = 0; i < 4; i++) await expect(chatComplete([msg("q")])).resolves.toBe("");
    expect(generateText).toHaveBeenCalledTimes(4);
  });
});

describe("chatStream governance: timeout, retry & no-retry-after-tokens", () => {
  it("NEVER retries or falls back after first yielded delta even on 503", async () => {
    setupEnv({ LLM_MAX_RETRIES: "4", LLM_FALLBACK_MODEL: "fb-stream" });
    vi.mocked(streamText).mockReturnValue({
      textStream: (async function* () {
        yield "tok1";
        throw httpErr(503);
      })(),
      usage: Promise.resolve({ inputTokens: 5, outputTokens: 1 }),
    } as unknown as MockStreamResult);

    const deltas: string[] = [];
    await expect(
      (async () => {
        for await (const d of chatStream([msg("q")])) deltas.push(d);
      })()
    ).rejects.toThrow("upstream 503");
    expect(deltas).toEqual(["tok1"]);
    expect(streamText).toHaveBeenCalledTimes(1);
    expect(getMetricsSnapshot().llm).toMatchObject({ calls: 1, errors: 1 });
  });

  it("prefers onError error and does not retry when stream fails after a delta (usage rejects)", async () => {
    setupEnv({ LLM_MAX_RETRIES: "3", LLM_FALLBACK_MODEL: "fb-stream" });
    const providerErr = httpErr(503);
    vi.mocked(streamText).mockImplementation(((opts: { onError?: (a: { error: unknown }) => void }) => {
      return {
        textStream: (async function* () {
          opts.onError?.({ error: providerErr });
          yield "partial";
        })(),
        usage: preRejectedUsage(),
      } as unknown as MockStreamResult;
    }) as typeof streamText);

    const deltas: string[] = [];
    await expect(
      (async () => {
        for await (const d of chatStream([msg("q")])) deltas.push(d);
      })()
    ).rejects.toBe(providerErr);
    expect(deltas).toEqual(["partial"]);
    expect(streamText).toHaveBeenCalledTimes(1);
  });

  it("throws onError provider error even when usage promise resolves after zero-token error", async () => {
    setupEnv({ LLM_MAX_RETRIES: "0" });
    const providerErr = httpErr(402);
    vi.mocked(streamText).mockImplementation(((opts: { onError?: (a: { error: unknown }) => void }) => {
      opts.onError?.({ error: providerErr });
      return {
        textStream: (async function* () { /* empty */ })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 0 }),
      } as unknown as MockStreamResult;
    }) as typeof streamText);
    await expect(collectStream()).rejects.toBe(providerErr);
  });

  it("MAY retry before first token for transient error and records usage once", async () => {
    const { primary } = setupEnv({ LLM_MAX_RETRIES: "2" });
    let calls = 0;
    vi.mocked(streamText).mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return {
          textStream: (async function* () {
            throw httpErr(503);
          })(),
          usage: preRejectedUsage(),
        } as unknown as MockStreamResult;
      }
      return textResultStream(["你", "好"], { inputTokens: 7, outputTokens: 4 });
    });
    await expect(collectStream()).resolves.toEqual(["你", "好"]);
    expect(calls).toBe(2);
    expect(getMetricsSnapshot().llm).toMatchObject({ calls: 1, errors: 0, promptTokens: 7, completionTokens: 4 });
    expect(streamModels()).toEqual([primary, primary]);
  });

  it("stream fallback before first token works when primary retries are exhausted", async () => {
    const { primary } = setupEnv({ LLM_MAX_RETRIES: "0", LLM_FALLBACK_MODEL: "fb-stream" });
    // Make primary throw via onError + usage reject:
    vi.mocked(streamText).mockImplementation(((opts: { model: { modelId: string }; onError?: (a: { error: unknown }) => void }) => {
      if (opts.model.modelId === primary) {
        opts.onError?.({ error: httpErr(500) });
        return {
          textStream: (async function* () { /* none */ })(),
          usage: preRejectedUsage(),
        } as unknown as MockStreamResult;
      }
      return textResultStream(["fb-token"]);
    }) as typeof streamText);
    await expect(collectStream()).resolves.toEqual(["fb-token"]);
    expect(streamModels()).toEqual([primary, "fb-stream"]);
  });

  it("applies first-token timeout only before first delta; long stream after tokens is not cut", async () => {
    setupEnv({
      LLM_STREAM_FIRST_TOKEN_TIMEOUT_MS: "40",
      LLM_TIMEOUT_MS: "10000",
      LLM_MAX_RETRIES: "1",
    });
    let calls = 0;
    vi.mocked(streamText).mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return {
          textStream: (async function* () {
            await new Promise(() => {}); // never produces first token
          })(),
          usage: new Promise(() => {}),
        } as unknown as MockStreamResult;
      }
      return {
        textStream: (async function* () {
          yield "first";
          await new Promise((r) => setTimeout(r, 80)); // > 40ms first-token budget, healthy stream
          yield "second";
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 2 }),
      } as unknown as MockStreamResult;
    });
    await expect(collectStream()).resolves.toEqual(["first", "second"]);
    expect(streamText).toHaveBeenCalledTimes(2);
  });

  it("caller abort after first delta stops stream immediately without retry", async () => {
    setupEnv({ LLM_MAX_RETRIES: "3" });
    const c = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(streamText).mockImplementation(((opts: { abortSignal?: AbortSignal }) => {
      capturedSignal = opts.abortSignal;
      return {
        textStream: (async function* () {
          yield "part";
          if (opts.abortSignal?.aborted) throw opts.abortSignal.reason;
          await new Promise((resolve, reject) => {
            opts.abortSignal?.addEventListener("abort", () => reject(opts.abortSignal?.reason), { once: true });
          });
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
      } as unknown as MockStreamResult;
    }) as typeof streamText);

    const deltas: string[] = [];
    const p = (async () => {
      for await (const d of chatStream([msg("q")], { signal: c.signal })) {
        deltas.push(d);
        if (d === "part") c.abort(new Error("client-disconnect"));
      }
    })();
    await expect(p).rejects.toThrow("client-disconnect");
    expect(deltas).toEqual(["part"]);
    expect(streamText).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("chatStream throws fast when breaker open and never calls SDK", async () => {
    setupEnv({ LLM_MAX_RETRIES: "0", LLM_BREAKER_FAILURE_THRESHOLD: "1", LLM_BREAKER_COOLDOWN_MS: "60000" });
    vi.mocked(streamText).mockImplementation(() => {
      throw httpErr(500);
    });
    await expect(collectStream()).rejects.toThrow("upstream 500");
    await expect(collectStream()).rejects.toMatchObject({ code: "llm_circuit_open" });
    expect(streamText).toHaveBeenCalledTimes(1);
  });
});

describe("global & per-user concurrency semaphores", () => {
  it("enforces global concurrency cap across mixed chatComplete + chatStream and FIFO order", async () => {
    setupEnv({ LLM_MAX_CONCURRENCY: "2", LLM_USER_MAX_CONCURRENCY: "10" });
    let active = 0;
    let maxActive = 0;
    const started: number[] = [];
    const releases: Array<() => void> = [];
    vi.mocked(generateText).mockImplementation((() => {
      const idx = started.length;
      started.push(idx);
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise<MockTextResult>((resolve) => {
        releases.push(() => {
          active--;
          resolve({ text: `r${idx}`, usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
        });
      });
    }) as typeof generateText);

    const ps = [0, 1, 2, 3, 4].map((i) =>
      runWithUser(`u_global_${i}`, () => chatComplete([msg(`q${i}`)]))
    );
    await vi.waitFor(() => expect(started.length).toBe(2));
    expect(maxActive).toBe(2);
    // FIFO: waiters 2,3,4 pending; release first two -> next two start.
    releases[0]();
    releases[1]();
    await vi.waitFor(() => expect(started.length).toBe(4));
    releases[2]?.();
    releases[3]?.();
    await vi.waitFor(() => expect(started.length).toBe(5));
    releases[4]?.();
    const out = await Promise.all(ps);
    expect(out).toHaveLength(5);
    expect(maxActive).toBe(2);
  });

  it("chatStream also holds global concurrency permit (mixed with chatComplete)", async () => {
    setupEnv({ LLM_MAX_CONCURRENCY: "1", LLM_USER_MAX_CONCURRENCY: "5" });
    const hold = deferred<MockTextResult>();
    vi.mocked(generateText).mockImplementation((() => hold.promise) as typeof generateText);
    vi.mocked(streamText).mockReturnValue(textResultStream(["s"]));

    const c1 = chatComplete([msg("1")]);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    // Stream must wait for the global permit held by c1:
    const sPromise = collectStream();
    await new Promise((r) => setTimeout(r, 15));
    expect(streamText).not.toHaveBeenCalled();
    hold.resolve({ text: "c1", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
    await expect(c1).resolves.toBe("c1");
    await expect(sPromise).resolves.toEqual(["s"]);
    expect(streamText).toHaveBeenCalledTimes(1);
  });

  it("enforces per-user concurrency limit independently per userKey", async () => {
    setupEnv({ LLM_MAX_CONCURRENCY: "10", LLM_USER_MAX_CONCURRENCY: "1" });
    const activeByUser = new Map<string, number>();
    let maxPerA = 0;
    let globalMax = 0;
    let globalActive = 0;
    const pending: Array<() => void> = [];
    const { getCurrentUserId } = await import("@/lib/models/context");
    vi.mocked(generateText).mockImplementation((() => {
      const u = getCurrentUserId() ?? "anon";
      globalActive++;
      globalMax = Math.max(globalMax, globalActive);
      activeByUser.set(u, (activeByUser.get(u) ?? 0) + 1);
      if (u === "userA") maxPerA = Math.max(maxPerA, activeByUser.get(u) ?? 0);
      return new Promise<MockTextResult>((resolve) => {
        pending.push(() => {
          globalActive--;
          activeByUser.set(u, (activeByUser.get(u) ?? 1) - 1);
          resolve({ text: "ok", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
        });
      });
    }) as typeof generateText);
    const a1 = runWithUser("userA", () => chatComplete([msg("a1")]));
    const a2 = runWithUser("userA", () => chatComplete([msg("a2")]));
    const b1 = runWithUser("userB", () => chatComplete([msg("b1")]));
    await vi.waitFor(() => expect(pending.length).toBe(2)); // a1 + b1 running, a2 queued behind userA limit
    expect(maxPerA).toBe(1);
    expect(globalMax).toBe(2);
    pending[0]();
    await vi.waitFor(() => expect(pending.length).toBe(3)); // a2 starts after a1 releases
    pending.forEach((fn) => fn());
    await Promise.all([a1, a2, b1]);
    expect(maxPerA).toBe(1);
  });

  it("rejects queue timeout promptly, removes waiter from queue, and releases permits on error", async () => {
    setupEnv({ LLM_USER_MAX_CONCURRENCY: "1", LLM_QUEUE_TIMEOUT_MS: "30" });
    const hold = deferred<MockTextResult>();
    vi.mocked(generateText).mockImplementationOnce((() => hold.promise) as typeof generateText);

    const first = runWithUser("u_q", () => chatComplete([msg("1")]));
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));

    const queuedCall = runWithUser("u_q", () => chatComplete([msg("2")])) as Promise<string>;
    await expect(queuedCall).rejects.toMatchObject({
      name: "LlmQueueTimeoutError",
      code: "llm_queue_timeout",
    });
    expect(generateText).toHaveBeenCalledTimes(1); // timed-out waiter never started an LLM call

    hold.resolve({ text: "done1", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
    await expect(first).resolves.toBe("done1");

    // Permit released cleanly after waiter timeout and later calls still acquire.
    mockText("after-timeout");
    await expect(runWithUser("u_q", () => chatComplete([msg("4")]))).resolves.toBe("after-timeout");
  });

  it("removes queued waiter on caller abort and releases permits after error and early stream return", async () => {
    setupEnv({ LLM_USER_MAX_CONCURRENCY: "1", LLM_QUEUE_TIMEOUT_MS: "60000" });
    const hold = deferred<MockTextResult>();
    vi.mocked(generateText).mockImplementationOnce((() => hold.promise) as typeof generateText);

    const first = runWithUser("u_qabort", () => chatComplete([msg("1")]));
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));

    const c = new AbortController();
    const reason = new Error("stop-waiting");
    const queued = runWithUser("u_qabort", () => chatComplete([msg("2")], { signal: c.signal }));
    const queuedAssertion = expect(queued).rejects.toBe(reason);
    c.abort(reason);
    await queuedAssertion;

    hold.resolve({ text: "done1", usage: { inputTokens: 1, outputTokens: 1 } } as MockTextResult);
    await expect(first).resolves.toBe("done1");

    // Permit released on error: non-retryable error doesn't wedge the semaphore.
    vi.mocked(generateText).mockRejectedValueOnce(new Error("fatal-now"));
    await expect(runWithUser("u_qabort", () => chatComplete([msg("4")]))).rejects.toThrow("fatal-now");

    // Permit released on early stream consumer return (and aborts upstream fetch):
    let upstreamSignal: AbortSignal | undefined;
    vi.mocked(streamText).mockImplementationOnce(((opts: { abortSignal?: AbortSignal }) => {
      upstreamSignal = opts.abortSignal;
      return textResultStream(["d1", "d2", "d3"]);
    }) as typeof streamText);
    const gen = chatStream([msg("s3")]);
    const n1 = await runWithUser("u_qabort", () => gen.next()) as IteratorResult<string>;
    expect(n1.value).toBe("d1");
    await runWithUser("u_qabort", () => gen.return(undefined));
    expect(upstreamSignal?.aborted).toBe(true);

    mockText("after-return");
    await expect(runWithUser("u_qabort", () => chatComplete([msg("5")]))).resolves.toBe("after-return");
  });
});

describe("token / cost budget hard cap", () => {
  it("blocks calls once global daily token budget reached, then resets on next UTC day", async () => {
    let now = Date.UTC(2031, 0, 1, 12, 0, 0);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    setupEnv({ LLM_DAILY_TOKEN_BUDGET: "15", LLM_MAX_RETRIES: "0", LLM_FALLBACK_MODEL: "fb-budget" });
    mockText("first", { inputTokens: 10, outputTokens: 5 }); // exactly 15 tokens

    await expect(chatComplete([msg("1")])).resolves.toBe("first");
    expect(generateText).toHaveBeenCalledTimes(1);

    await expect(chatComplete([msg("2")])).rejects.toMatchObject({
      name: "LlmBudgetExceededError",
      code: "llm_budget_exceeded",
    });
    expect(generateText).toHaveBeenCalledTimes(1); // refused before SDK & before fallback
    await expect(collectStream()).rejects.toMatchObject({ code: "llm_budget_exceeded" });
    expect(streamText).not.toHaveBeenCalled();

    now += 24 * 60 * 60 * 1000; // next UTC day window resets budget
    await expect(chatComplete([msg("next-day")])).resolves.toBe("first");
  });

  it("enforces per-user daily token budget independently across tenants", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => Date.UTC(2031, 0, 2, 12, 0, 0));
    setupEnv({ LLM_USER_DAILY_TOKEN_BUDGET: "10", LLM_MAX_RETRIES: "0" });
    mockText("u", { inputTokens: 6, outputTokens: 4 });
    await expect(runWithUser("tenant-a", () => chatComplete([msg("a")]))).resolves.toBe("u");
    await expect(runWithUser("tenant-a", () => chatComplete([msg("a2")]))).rejects.toMatchObject({
      code: "llm_budget_exceeded",
    });
    await expect(runWithUser("tenant-b", () => chatComplete([msg("b")]))).resolves.toBe("u");
  });

  it("enforces cost budget with reference unit prices and accounts stream usage once", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => Date.UTC(2031, 0, 3, 12, 0, 0));
    setupEnv({
      LLM_DAILY_COST_BUDGET_USD: "0.02",
      LLM_PRICE_INPUT_PER_1M: "10",
      LLM_PRICE_OUTPUT_PER_1M: "10",
      LLM_MAX_RETRIES: "0",
    });
    mockText("cost", { inputTokens: 1000, outputTokens: 1000 }); // $0.01 + $0.01 = $0.02
    await expect(chatComplete([msg("c")])).resolves.toBe("cost");
    await expect(chatComplete([msg("c2")])).rejects.toMatchObject({ code: "llm_budget_exceeded" });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("records stream usage into token budget so subsequent chatComplete is blocked", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => Date.UTC(2031, 0, 4, 12, 0, 0));
    setupEnv({ LLM_DAILY_TOKEN_BUDGET: "10", LLM_MAX_RETRIES: "0" });
    vi.mocked(streamText).mockReturnValue(textResultStream(["ab", "cd"], { inputTokens: 6, outputTokens: 5 }));
    await expect(collectStream()).resolves.toEqual(["ab", "cd"]);
    await expect(chatComplete([msg("after-stream")])).rejects.toMatchObject({ code: "llm_budget_exceeded" });
    expect(generateText).not.toHaveBeenCalled();
  });

  it("falls back to char/4 estimation when provider usage is missing (complete & stream)", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => Date.UTC(2031, 0, 5, 12, 0, 0));
    setupEnv({ LLM_DAILY_TOKEN_BUDGET: "10", LLM_MAX_RETRIES: "0" });
    vi.mocked(generateText).mockResolvedValue({ text: "x".repeat(20), usage: undefined } as unknown as MockTextResult);
    await chatComplete([msg("x".repeat(40))]); // 10 prompt + 5 completion = 15 >= 10
    await expect(chatComplete([msg("2")])).rejects.toMatchObject({ code: "llm_budget_exceeded" });

    // Stream branch with missing usage fields:
    vi.spyOn(Date, "now").mockImplementation(() => Date.UTC(2031, 0, 6, 12, 0, 0));
    vi.mocked(streamText).mockReturnValue({
      textStream: (async function* () { yield "12345678"; })(), // 8 chars -> 2 tokens
      usage: Promise.resolve({}),
    } as unknown as MockStreamResult);
    await expect(collectStream()).resolves.toEqual(["12345678"]);
  });

  it("demo mode ignores budget/breaker/semaphore and never calls SDK", async () => {
    vi.stubEnv("LLM_DAILY_TOKEN_BUDGET", "1");
    vi.stubEnv("LLM_FALLBACK_MODEL", "fb");
    vi.stubEnv("LLM_MAX_CONCURRENCY", "1");
    // OPENAI_API_KEY not stubbed -> resolveChatConfig returns null (demo mode).
    await expect(chatComplete([msg("demo")])).resolves.toBe("");
    await expect(collectStream()).resolves.toEqual([]);
    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });
});

describe("governance pure helpers", () => {
  it("computes full-jitter capped exponential backoff and bounded Retry-After variants", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(computeRetryDelayMs(0, httpErr(500), 300)).toBe(150); // 0.5 * 300
    expect(computeRetryDelayMs(10, httpErr(500), 300)).toBe(2500); // capped 5000 * 0.5
    // Retry-After seconds capped at 5s:
    expect(computeRetryDelayMs(0, httpErr(429, { responseHeaders: { "Retry-After": "30" } }), 300)).toBe(5000);
    // Case-insensitive Headers instance:
    expect(computeRetryDelayMs(0, httpErr(429, { responseHeaders: new Headers({ "retry-after": "0.5" }) }), 300)).toBe(500);
    // HTTP-date Retry-After:
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(computeRetryDelayMs(0, httpErr(503, { headers: { "Retry-After": new Date(now + 2000).toUTCString() } }), 300)).toBeGreaterThanOrEqual(1000);
    // Invalid Retry-After falls back to jitter:
    expect(computeRetryDelayMs(1, httpErr(503, { responseHeaders: { "retry-after": "not-a-date" } }), 100)).toBe(100);
    // Negative numeric Retry-After clamps to 0:
    expect(computeRetryDelayMs(1, httpErr(503, { responseHeaders: { "retry-after": "-5" } }), 100)).toBe(0);
    // Retry-After nested in cause / errors arrays:
    expect(computeRetryDelayMs(0, { cause: httpErr(429, { responseHeaders: { "retry-after": "1" } }) }, 100)).toBe(1000);
    expect(computeRetryDelayMs(0, { errors: [httpErr(429, { responseHeaders: { "retry-after": "2" } })] }, 100)).toBe(2000);
  });

  it("classifies retryable errors across status, network codes, wrappers and causes", () => {
    expect(isRetryableLlmError(null)).toBe(false);
    expect(isRetryableLlmError("string")).toBe(false);
    expect(isRetryableLlmError(httpErr(429))).toBe(true);
    expect(isRetryableLlmError(httpErr(500))).toBe(true);
    expect(isRetryableLlmError(httpErr(403))).toBe(false);
    expect(isRetryableLlmError({ code: "UND_ERR_SOCKET" })).toBe(true);
    expect(isRetryableLlmError({ code: "ETIMEDOUT" })).toBe(true);
    expect(isRetryableLlmError({ code: "llm_timeout" })).toBe(true);
    expect(isRetryableLlmError(new TypeError("boom"))).toBe(true);
    expect(isRetryableLlmError(new Error("network request failed"))).toBe(true);
    expect(isRetryableLlmError({ name: "AI_RetryError" })).toBe(true);
    expect(isRetryableLlmError({ name: "AI_RetryError", errors: [httpErr(400)] })).toBe(false);
    expect(isRetryableLlmError({ errors: [httpErr(503)] })).toBe(true);
    expect(isRetryableLlmError({ isRetryable: true })).toBe(true);
    expect(isRetryableLlmError({ cause: httpErr(502) })).toBe(true);
    // Depth guard (>4) prevents infinite recursion on cyclic causes:
    const cyclic: Record<string, unknown> = {};
    cyclic.cause = cyclic;
    expect(isRetryableLlmError(cyclic)).toBe(false);
  });

  it("reads config dynamically and falls back to defaults on invalid env values", () => {
    vi.stubEnv("LLM_TIMEOUT_MS", "abc");
    vi.stubEnv("LLM_MAX_RETRIES", "-3");
    vi.stubEnv("LLM_MAX_CONCURRENCY", "0");
    vi.stubEnv("LLM_DAILY_COST_BUDGET_USD", "1.25");
    vi.stubEnv("LLM_PRICE_INPUT_PER_1M", "3.5");
    const c1 = getLlmGovernanceConfig();
    expect(c1).toMatchObject({ timeoutMs: 60_000, streamFirstTokenTimeoutMs: 60_000, maxRetries: 2, maxConcurrency: 32 });
    expect(c1.dailyCostBudgetUsd).toBe(1.25);
    expect(c1.priceInputPer1M).toBe(3.5);
    vi.stubEnv("LLM_TIMEOUT_MS", "1234");
    vi.stubEnv("LLM_FALLBACK_MODEL", "  my-fb  ");
    expect(getLlmGovernanceConfig().streamFirstTokenTimeoutMs).toBe(1234);
    expect(getLlmGovernanceConfig().fallbackModel).toBe("my-fb");
  });

  it("createAttemptControl rejects race immediately on pre-aborted signal and cleans up", async () => {
    const outer = new AbortController();
    outer.abort(new Error("pre"));
    const control = createAttemptControl(outer.signal, 50_000);
    await expect(control.race(Promise.resolve("x"))).rejects.toThrow("pre");
    control.abortLocal();
    control.dispose();
    // dispose after abort is idempotent
    control.dispose();
  });
});
