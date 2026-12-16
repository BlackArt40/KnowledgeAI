import { describe, expect, it, vi } from "vitest";
import { createSseResponse, type SseProducer } from "./sse-produce";

describe("createSseResponse", () => {
  it("writes data frames and closes once", async () => {
    const cleanup = vi.fn();
    const req = new Request("http://localhost/events");
    const res = createSseResponse(req, (sse) => {
      sse.send({ type: "init" });
      sse.close();
      return cleanup;
    });

    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    // SSE 必须关闭代理缓冲，否则 nginx 会攒成整包下发（前端表现为一次性出全文）。
    expect(res.headers.get("X-Accel-Buffering")).toBe("no");
    expect(await res.text()).toBe('data: {"type":"init"}\n\n');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("runs cleanup when the request aborts before handler settles", async () => {
    const ac = new AbortController();
    const cleanup = vi.fn();
    const req = new Request("http://localhost/events", { signal: ac.signal });

    const res = createSseResponse(req, () => cleanup);
    ac.abort();
    await res.text().catch(() => undefined);
    expect(cleanup).toHaveBeenCalled();
  });

  it("calls onTimeout and closes the stream", async () => {
    const req = new Request("http://localhost/events");
    const onTimeout = vi.fn();
    const res = createSseResponse(
      req,
      (sse) => {
        sse.send({ type: "init" });
      },
      { heartbeatMs: 40, timeoutMs: 300, onTimeout }
    );

    // Reading the body starts the stream (and its timers).
    const body = res.text();
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(await body).toContain('data: {"type":"init"}');
  });

  it("按空闲计时而不是总时长：持续有帧就不会超时", async () => {
    const req = new Request("http://localhost/events");
    const onTimeout = vi.fn();
    let sseRef: SseProducer | undefined;
    const res = createSseResponse(
      req,
      (sse) => {
        sseRef = sse;
        sse.send({ type: "init" });
      },
      { heartbeatMs: 0, timeoutMs: 150, onTimeout }
    );
    const body = res.text();

    // 总时长 300ms > timeoutMs(150)，但每 50ms 都有一帧，空闲时间始终 < 150ms。
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      sseRef?.send({ type: "tick", i });
    }
    expect(onTimeout).not.toHaveBeenCalled();
    sseRef?.close();
    expect(await body).toContain('"type":"tick"');
  });

  it("heartbeatResetsIdle：心跳写入成功即刷新空闲计时（presence）", async () => {
    const req = new Request("http://localhost/events");
    const onTimeout = vi.fn();
    let sseRef: SseProducer | undefined;
    const res = createSseResponse(
      req,
      (sse) => {
        sseRef = sse;
        sse.send({ type: "init" });
      },
      { heartbeatMs: 40, timeoutMs: 150, heartbeatResetsIdle: true, onTimeout }
    );
    const body = res.text();

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(onTimeout).not.toHaveBeenCalled();
    sseRef?.close();
    expect(await body).toContain(": ping");
  });

  it("默认心跳不刷新空闲计时：静默的上游仍会超时", async () => {
    const req = new Request("http://localhost/events");
    const onTimeout = vi.fn();
    const res = createSseResponse(req, (sse) => {
      sse.send({ type: "init" });
    }, {
      heartbeatMs: 40,
      timeoutMs: 150,
      onTimeout,
    });

    const body = res.text();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(onTimeout).toHaveBeenCalledTimes(1);
    await body;
  });
});
