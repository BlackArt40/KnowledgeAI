// ---------------------------------------------------------------------------
// LLM call governance: per-attempt timeout control, retry classification &
// jitter backoff, model circuit breakers, global/per-user concurrency gates,
// and UTC-day token/cost budgets.
//
// All state is module-local (never globalThis slots — store-registry guard).
// Env-derived limits are read dynamically on each call so vi.stubEnv works and
// config changes do not require a process restart. Under single-replica
// deployment (ADR-0011) one process is the whole runtime; state is not shared
// across multiple replicas.
// ---------------------------------------------------------------------------

export interface LlmGovernanceConfig {
  timeoutMs: number;
  streamFirstTokenTimeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  fallbackModel: string;
  breakerFailureThreshold: number;
  breakerCooldownMs: number;
  maxConcurrency: number;
  userMaxConcurrency: number;
  queueTimeoutMs: number;
  dailyTokenBudget: number;
  dailyCostBudgetUsd: number;
  userDailyTokenBudget: number;
  priceInputPer1M: number;
  priceOutputPer1M: number;
}

const RETRY_CAP_MS = 5_000;

function numEnv(name: string, fallback: number, min: number, integer = true): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return integer ? Math.floor(n) : n;
}

export function getLlmGovernanceConfig(): LlmGovernanceConfig {
  const timeoutMs = numEnv("LLM_TIMEOUT_MS", 60_000, 1);
  return {
    timeoutMs,
    streamFirstTokenTimeoutMs: numEnv("LLM_STREAM_FIRST_TOKEN_TIMEOUT_MS", timeoutMs, 1),
    maxRetries: numEnv("LLM_MAX_RETRIES", 2, 0),
    retryBaseDelayMs: numEnv("LLM_RETRY_BASE_DELAY_MS", 300, 0),
    fallbackModel: process.env.LLM_FALLBACK_MODEL?.trim() || "",
    breakerFailureThreshold: numEnv("LLM_BREAKER_FAILURE_THRESHOLD", 5, 1),
    breakerCooldownMs: numEnv("LLM_BREAKER_COOLDOWN_MS", 30_000, 1),
    maxConcurrency: numEnv("LLM_MAX_CONCURRENCY", 32, 1),
    userMaxConcurrency: numEnv("LLM_USER_MAX_CONCURRENCY", 8, 1),
    queueTimeoutMs: numEnv("LLM_QUEUE_TIMEOUT_MS", 30_000, 1),
    dailyTokenBudget: numEnv("LLM_DAILY_TOKEN_BUDGET", 0, 0),
    dailyCostBudgetUsd: numEnv("LLM_DAILY_COST_BUDGET_USD", 0, 0, false),
    userDailyTokenBudget: numEnv("LLM_USER_DAILY_TOKEN_BUDGET", 0, 0),
    priceInputPer1M: numEnv("LLM_PRICE_INPUT_PER_1M", 2.5, 0, false),
    priceOutputPer1M: numEnv("LLM_PRICE_OUTPUT_PER_1M", 10, 0, false),
  };
}

// ── Errors ───────────────────────────────────────────────────────────────

class LlmTimeoutError extends Error {
  readonly code = "llm_timeout";
  constructor(timeoutMs: number) {
    super(`LLM call timed out after ${timeoutMs}ms`);
    this.name = "LlmTimeoutError";
  }
}

class LlmQueueTimeoutError extends Error {
  readonly code = "llm_queue_timeout";
  constructor(timeoutMs: number) {
    super(`LLM concurrency queue wait timed out after ${timeoutMs}ms`);
    this.name = "LlmQueueTimeoutError";
  }
}

export class LlmCircuitOpenError extends Error {
  readonly code = "llm_circuit_open";
  constructor(modelKey: string) {
    super(`LLM circuit breaker open for ${modelKey}`);
    this.name = "LlmCircuitOpenError";
  }
}

class LlmBudgetExceededError extends Error {
  readonly code = "llm_budget_exceeded";
  constructor(scope: string) {
    super(`LLM daily budget exceeded (${scope})`);
    this.name = "LlmBudgetExceededError";
  }
}

export function isLlmBudgetExceededError(err: unknown): boolean {
  return (
    (err as { code?: unknown } | null)?.code === "llm_budget_exceeded" ||
    (err as { name?: unknown } | null)?.name === "LlmBudgetExceededError"
  );
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

// ── Attempt timeout control ──────────────────────────────────────────────

export interface AttemptControl {
  signal: AbortSignal;
  timeoutError: LlmTimeoutError;
  timedOut: () => boolean;
  stopTimer: () => void;
  abortLocal: () => void;
  race: <T>(p: Promise<T>) => Promise<T>;
  dispose: () => void;
}

/** Link an operation's timeout controller to the caller's abort signal. */
export function createAttemptControl(outerSignal: AbortSignal | undefined, timeoutMs: number): AttemptControl {
  const controller = new AbortController();
  const timeoutError = new LlmTimeoutError(timeoutMs);
  let timedOut = false;
  const onOuterAbort = () => {
    if (!controller.signal.aborted) controller.abort(outerSignal?.reason);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) controller.abort(timeoutError);
  }, timeoutMs);
  timer.unref?.();
  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timeoutError,
    timedOut: () => timedOut,
    stopTimer: () => {
      clearTimeout(timer);
    },
    abortLocal: () => {
      if (!controller.signal.aborted) controller.abort();
    },
    race: <T>(p: Promise<T>): Promise<T> => {
      const signal = controller.signal;
      // Swallow late rejections from an attempt whose race already timed out.
      void p.catch(() => {});
      if (signal.aborted) return Promise.reject(signal.reason ?? timeoutError);
      let onAbort = () => {};
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? timeoutError);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([p, abortPromise]).finally(() => {
        signal.removeEventListener("abort", onAbort);
      });
    },
    dispose: () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

// ── Retry classification, Retry-After & jitter backoff ──────────────────

interface ErrorLike {
  statusCode?: unknown;
  code?: unknown;
  name?: unknown;
  message?: unknown;
  cause?: unknown;
  errors?: unknown;
  isRetryable?: unknown;
  responseHeaders?: unknown;
  headers?: unknown;
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "ESOCKETTIMEDOUT",
  "ECONNABORTED",
]);

function statusOf(err: unknown): number | undefined {
  const sc = (err as ErrorLike | null)?.statusCode;
  return typeof sc === "number" ? sc : undefined;
}

export function isRetryableLlmError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object") return false;
  if (depth > 4) return false;
  const e = err as ErrorLike;
  if (e.code === "llm_timeout" || e.name === "LlmTimeoutError") return true;
  const status = statusOf(err);
  // Explicit HTTP status decides directly: only 429 and 5xx are retried; 4xx never.
  if (status !== undefined) return status === 429 || status >= 500;
  if (typeof e.code === "string") {
    if (NETWORK_CODES.has(e.code) || e.code.startsWith("UND_ERR_")) return true;
  }
  if (err instanceof TypeError) return true;
  if (typeof e.message === "string" && /fetch failed|socket hang up|network error|network request failed/i.test(e.message)) {
    return true;
  }
  if (e.name === "AI_RetryError") {
    if (!Array.isArray(e.errors) || e.errors.length === 0) return true;
    return e.errors.some((inner) => isRetryableLlmError(inner, depth + 1));
  }
  if (Array.isArray(e.errors) && e.errors.some((inner) => isRetryableLlmError(inner, depth + 1))) return true;
  if (e.isRetryable === true) return true;
  if (e.cause !== undefined) return isRetryableLlmError(e.cause, depth + 1);
  return false;
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const h = headers as { get?: (k: string) => string | null } & Record<string, unknown>;
  if (typeof h.get === "function") {
    const v = h.get(name);
    return typeof v === "string" ? v : undefined;
  }
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  return key !== undefined ? String(h[key]) : undefined;
}

function retryAfterMsFrom(err: unknown, depth = 0): number | undefined {
  if (!err || typeof err !== "object" || depth > 3) return undefined;
  const e = err as ErrorLike;
  for (const headers of [e.responseHeaders, e.headers]) {
    const raw = headerValue(headers, "retry-after")?.trim();
    if (raw) {
      const seconds = Number(raw);
      let ms: number;
      if (Number.isFinite(seconds)) {
        ms = seconds * 1000;
      } else {
        const at = Date.parse(raw);
        if (!Number.isFinite(at)) continue;
        ms = at - Date.now();
      }
      return Math.min(RETRY_CAP_MS, Math.max(0, ms));
    }
  }
  const fromCause = retryAfterMsFrom(e.cause, depth + 1);
  if (fromCause !== undefined) return fromCause;
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) {
      const v = retryAfterMsFrom(inner, depth + 1);
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

/** Full-jitter capped exponential backoff, or bounded Retry-After when provided. */
export function computeRetryDelayMs(attemptIndex: number, err: unknown, baseDelayMs: number): number {
  const retryAfter = retryAfterMsFrom(err);
  if (retryAfter !== undefined) return retryAfter;
  const cap = Math.min(RETRY_CAP_MS, Math.max(0, baseDelayMs) * 2 ** Math.max(0, attemptIndex));
  return Math.random() * cap;
}

export function shouldTryFallbackModel(err: unknown, yieldedTokens: boolean): boolean {
  if (yieldedTokens || isLlmBudgetExceededError(err)) return false;
  if (err instanceof LlmCircuitOpenError) return true;
  return statusOf(err) !== undefined || isRetryableLlmError(err);
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ── Circuit breaker (per baseUrl|model) ──────────────────────────────────

interface BreakerState {
  failures: number;
  openUntil: number;
  probeInFlight: boolean;
}

const breakers = new Map<string, BreakerState>();
const MAX_BREAKER_ENTRIES = 10_000;

/** "closed" = normal call; "probe" = half-open probe; "denied" = open or probe busy. */
export function beginBreakerCall(key: string): "closed" | "probe" | "denied" {
  const st = breakers.get(key);
  if (!st || st.openUntil === 0) return "closed";
  const now = Date.now();
  if (st.openUntil > now) return "denied";
  if (st.probeInFlight) return "denied";
  st.probeInFlight = true;
  return "probe";
}

export function breakerSuccess(key: string): void {
  breakers.delete(key);
}

/** Release a half-open probe slot without penalizing (caller abort / cleanup). */
export function releaseBreakerProbe(key: string): void {
  const st = breakers.get(key);
  if (st) st.probeInFlight = false;
}

/** Record a final model-candidate failure; consecutive threshold opens breaker. */
export function recordBreakerFailure(key: string, err: unknown): void {
  if (isLlmBudgetExceededError(err)) {
    releaseBreakerProbe(key);
    return;
  }
  const status = statusOf(err);
  if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
    releaseBreakerProbe(key);
    return;
  }
  const cfg = getLlmGovernanceConfig();
  let st = breakers.get(key);
  if (!st) {
    if (breakers.size >= MAX_BREAKER_ENTRIES) {
      const oldest = breakers.keys().next().value;
      if (oldest !== undefined) breakers.delete(oldest);
    }
    st = { failures: 0, openUntil: 0, probeInFlight: false };
    breakers.set(key, st);
  }
  const wasHalfOpenOrOpen = st.openUntil !== 0;
  st.probeInFlight = false;
  st.failures += 1;
  if (wasHalfOpenOrOpen || st.failures >= cfg.breakerFailureThreshold) {
    st.failures = Math.max(st.failures, cfg.breakerFailureThreshold);
    st.openUntil = Date.now() + cfg.breakerCooldownMs;
  }
}

// ── Global + per-user concurrency gate (FIFO, non-blocking across users) ──

interface GateWaiter {
  userKey: string;
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const gate = {
  globalActive: 0,
  userActive: new Map<string, number>(),
  waiters: [] as GateWaiter[],
};

function userActiveCount(userKey: string): number {
  return gate.userActive.get(userKey) ?? 0;
}

function incrementGate(userKey: string): void {
  gate.globalActive += 1;
  gate.userActive.set(userKey, userActiveCount(userKey) + 1);
}

function makeGateRelease(userKey: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    gate.globalActive = Math.max(0, gate.globalActive - 1);
    const next = Math.max(0, userActiveCount(userKey) - 1);
    if (next === 0) gate.userActive.delete(userKey);
    else gate.userActive.set(userKey, next);
    drainGate();
  };
}

function cleanupWaiter(w: GateWaiter): void {
  if (w.timer !== undefined) clearTimeout(w.timer);
  if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
}

function canFit(userKey: string, maxGlobal: number, maxUser: number): boolean {
  return gate.globalActive < maxGlobal && userActiveCount(userKey) < maxUser;
}

function drainGate(): void {
  const cfg = getLlmGovernanceConfig();
  for (let i = 0; i < gate.waiters.length; ) {
    const w = gate.waiters[i];
    if (!canFit(w.userKey, cfg.maxConcurrency, cfg.userMaxConcurrency)) {
      i++;
      continue;
    }
    gate.waiters.splice(i, 1);
    incrementGate(w.userKey);
    cleanupWaiter(w);
    w.resolve(makeGateRelease(w.userKey));
  }
}

function removeWaiter(w: GateWaiter): void {
  const idx = gate.waiters.indexOf(w);
  if (idx >= 0) gate.waiters.splice(idx, 1);
}

export function acquireLlmConcurrency(userKey: string, signal?: AbortSignal): Promise<() => void> {
  throwIfAborted(signal);
  drainGate();
  const cfg = getLlmGovernanceConfig();
  if (gate.waiters.length === 0 && canFit(userKey, cfg.maxConcurrency, cfg.userMaxConcurrency)) {
    incrementGate(userKey);
    return Promise.resolve(makeGateRelease(userKey));
  }
  return new Promise<(() => void)>((resolve, reject) => {
    const w: GateWaiter = { userKey, resolve, reject };
    if (signal) {
      w.signal = signal;
      w.onAbort = () => {
        removeWaiter(w);
        cleanupWaiter(w);
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", w.onAbort, { once: true });
    }
    w.timer = setTimeout(() => {
      removeWaiter(w);
      cleanupWaiter(w);
      reject(new LlmQueueTimeoutError(cfg.queueTimeoutMs));
    }, cfg.queueTimeoutMs);
    w.timer.unref?.();
    gate.waiters.push(w);
    drainGate();
  });
}

// ── Token / cost budget (UTC day window, module-local) ───────────────────

const budget = {
  day: "",
  globalTokens: 0,
  globalCostUsd: 0,
  userTokens: new Map<string, number>(),
};

function budgetDisabled(cfg: LlmGovernanceConfig): boolean {
  return cfg.dailyTokenBudget <= 0 && cfg.dailyCostBudgetUsd <= 0 && cfg.userDailyTokenBudget <= 0;
}

function rotateBudgetWindow(): void {
  const day = new Date(Date.now()).toISOString().slice(0, 10);
  if (budget.day !== day) {
    budget.day = day;
    budget.globalTokens = 0;
    budget.globalCostUsd = 0;
    budget.userTokens.clear();
  }
}

export function assertLlmBudget(userKey: string): void {
  const cfg = getLlmGovernanceConfig();
  if (budgetDisabled(cfg)) return;
  rotateBudgetWindow();
  if (cfg.dailyTokenBudget > 0 && budget.globalTokens >= cfg.dailyTokenBudget) {
    throw new LlmBudgetExceededError(`global tokens ${budget.globalTokens}/${cfg.dailyTokenBudget}`);
  }
  if (cfg.dailyCostBudgetUsd > 0 && budget.globalCostUsd >= cfg.dailyCostBudgetUsd) {
    throw new LlmBudgetExceededError(`global cost $${budget.globalCostUsd.toFixed(4)} >= $${cfg.dailyCostBudgetUsd}`);
  }
  if (cfg.userDailyTokenBudget > 0 && (budget.userTokens.get(userKey) ?? 0) >= cfg.userDailyTokenBudget) {
    throw new LlmBudgetExceededError(`user ${userKey} tokens`);
  }
}

/** Record provider-reported usage once per upstream attempt (char/4 estimate if missing). */
export function recordLlmBudgetUsage(
  userKey: string,
  usage: { promptTokens?: number; completionTokens?: number } | undefined,
  promptChars: number,
  completionChars: number
): void {
  const cfg = getLlmGovernanceConfig();
  if (budgetDisabled(cfg)) return;
  rotateBudgetWindow();
  const p = usage?.promptTokens ?? Math.ceil(Math.max(0, promptChars) / 4);
  const c = usage?.completionTokens ?? Math.ceil(Math.max(0, completionChars) / 4);
  budget.globalTokens += p + c;
  budget.globalCostUsd += (p / 1_000_000) * cfg.priceInputPer1M + (c / 1_000_000) * cfg.priceOutputPer1M;
  budget.userTokens.set(userKey, (budget.userTokens.get(userKey) ?? 0) + p + c);
}
