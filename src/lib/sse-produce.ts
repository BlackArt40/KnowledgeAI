// ---------------------------------------------------------------------------
// Shared SSE producer for Route Handlers.
//
// The consumer side lives in ./sse.ts. This side owns the repetitive parts:
// encoder, idempotent close, abort/cancel cleanup, heartbeat, idle timeout,
// and the response headers. Callers only subscribe, send frames, and return a
// cleanup function.
// ---------------------------------------------------------------------------

import { log } from "@/lib/obs/log";

export interface SseProducer {
  /** Send `data: <json>\n\n`; returns false once the client is gone. */
  send: (event: unknown) => boolean;
  /** Send a raw frame (used for `: ping`). */
  raw: (frame: string) => boolean;
  /** Close once; runs the handler cleanup. */
  close: () => void;
  /** Reset the idle timeout clock. */
  touch: () => void;
  readonly closed: boolean;
  readonly signal: AbortSignal;
}

export interface SseProducerOptions {
  /** Defaults to 30s. Set 0 to disable. */
  heartbeatMs?: number;
  /** Optional idle hard timeout; calls onTimeout then closes. */
  timeoutMs?: number;
  onTimeout?: (sse: SseProducer) => void;
  /** Called on every heartbeat tick (e.g. refresh presence TTL). */
  onHeartbeat?: (sse: SseProducer) => void;
  /** Count a successfully written heartbeat frame as activity (resets the idle
   *  clock). Off by default: for LLM/worker relays a ping proves only that the
   *  socket is writable, not that generation is progressing, so it must not
   *  postpone the idle timeout. Presence turns it on - its stream has no
   *  upstream work to stall and a purely event-driven idle clock would kick
   *  healthy long-lived tabs, flapping every member offline/online. */
  heartbeatResetsIdle?: boolean;
}

/** 统一空闲超时默认值：300s（按空闲计时，不是连接总时长）。 */
export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 300_000;

/**
 * Resolve a per-route idle timeout from an env var in seconds; blank / invalid /
 * non-positive values fall back to {@link DEFAULT_SSE_IDLE_TIMEOUT_MS}.
 */
export function resolveSseIdleTimeoutMs(envName: string): number {
  const seconds = Number(process.env[envName]);
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : DEFAULT_SSE_IDLE_TIMEOUT_MS;
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  // nginx 默认会缓冲 upstream 响应，SSE 会被攒成整包再下发（前端表现为
  // "最后一次性出现全文"）。显式关闭缓冲，保证逐帧到达。
  "X-Accel-Buffering": "no",
};

type Cleanup = void | (() => void) | null;
type Handler = (sse: SseProducer) => Cleanup | Promise<Cleanup>;

/**
 * Build a text/event-stream Response.
 *
 * The handler runs inside `start()`. It may be async (e.g. subscribe to an
 * async bus); its returned cleanup runs exactly once on close/abort/cancel.
 */
export function createSseResponse(
  req: Request,
  handler: Handler,
  options: SseProducerOptions = {}
): Response {
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const timeoutMs = options.timeoutMs;
  const enc = new TextEncoder();
  // Capture ONCE: some runtimes wrap the Request and expose a fresh signal per
  // access, so a listener attached via `req.signal` would never fire and
  // `req.signal.aborted` would read a different object than the one aborted.
  const reqSignal = req.signal;

  let cancelStream: () => void = () => {};

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let cleanup: (() => void) | undefined;
      let cleanupRun = false;
      let lastActivityAt = Date.now();
      let timer: ReturnType<typeof setInterval> | null = null;
      // 流的生命周期信号：客户端断开（abort 或 ReadableStream cancel）、空闲超时、
      // 正常关闭都会 abort。上游 LLM fetch 绑定它，保证流一停生成就停。
      const lifetime = new AbortController();

      const runCleanup = () => {
        if (cleanupRun) return;
        cleanupRun = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        try {
          cleanup?.();
        } catch {
          /* cleanup is best-effort */
        }
      };

      const close = () => {
        if (closed) return;
        closed = true;
        reqSignal.removeEventListener("abort", close);
        lifetime.abort();
        runCleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      cancelStream = close;

      const raw = (frame: string): boolean => {
        if (closed || reqSignal.aborted) return false;
        try {
          controller.enqueue(enc.encode(frame));
          return true;
        } catch {
          close();
          return false;
        }
      };

      const sse: SseProducer = {
        send: (event) => {
          const ok = raw(`data: ${JSON.stringify(event)}\n\n`);
          if (ok) lastActivityAt = Date.now();
          return ok;
        },
        raw,
        close,
        touch: () => {
          lastActivityAt = Date.now();
        },
        get closed() {
          return closed;
        },
        signal: lifetime.signal,
      };

      reqSignal.addEventListener("abort", close, { once: true });
      // The request may already be gone before the stream starts (aborted
      // while auth/retrieval was running) - close immediately, don't run the
      // handler for a dead connection.
      if (reqSignal.aborted) {
        close();
        return;
      }

      const tickMs = timeoutMs
        ? Math.min(heartbeatMs || 30_000, Math.max(250, Math.floor(timeoutMs / 2)))
        : heartbeatMs;

      if (tickMs > 0) {
        timer = setInterval(() => {
          if (closed) return;
          const idleMs = Date.now() - lastActivityAt;
          if (timeoutMs && idleMs >= timeoutMs) {
            options.onTimeout?.(sse);
            close();
            return;
          }
          if (heartbeatMs > 0) {
            options.onHeartbeat?.(sse);
            // Heartbeats keep proxies alive but must not reset the idle
            // timeout - otherwise a silent worker could keep a stream open
            // forever just by pinging. Routes whose ping *is* the liveness
            // proof opt in via heartbeatResetsIdle.
            if (idleMs >= heartbeatMs && raw(": ping\n\n") && options.heartbeatResetsIdle) {
              lastActivityAt = Date.now();
            }
          }
        }, tickMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }

      let result: ReturnType<Handler>;
      try {
        // Start synchronously so request-scoped work (subscribe/enqueue) is
        // visible to the caller before the Response is returned.
        result = handler(sse);
      } catch (err) {
        log.error({ err }, "[sse-produce] handler failed");
        close();
        return;
      }

      void Promise.resolve(result)
        .then((fn) => {
          cleanup = fn ?? undefined;
          if (!fn) return;
          if (closed || cleanupRun) {
            try {
              fn();
            } catch {
              /* cleanup is best-effort */
            }
          }
        })
        .catch((err) => {
          log.error({ err }, "[sse-produce] handler failed");
          close();
        });
    },
    cancel() {
      // Client disconnected without an abort (e.g. tab closed).
      cancelStream();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
