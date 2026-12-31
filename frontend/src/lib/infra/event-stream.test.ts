import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeEvents } from "./event-stream";

const enc = new TextEncoder();

function responseWith(chunks: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("subscribeEvents", () => {
  it("按 data: 帧回调，跳过 ping 注释帧", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      responseWith([': ping\n\n', 'data: {"type":"init"}\n\n', 'data: {"type":"docs","doc":{"id":"d1"}}\n\n'])
    );
    vi.stubGlobal("fetch", fetchMock);

    const events: Record<string, unknown>[] = [];
    const handle = subscribeEvents("/api/knowledge-base/kb1/events", {
      onEvent: (e) => events.push(e),
      reconnectMs: 0,
    });

    await vi.waitFor(() => expect(events).toHaveLength(2));
    handle.stop();
    expect(events[0]).toMatchObject({ type: "init" });
    expect(events[1]).toMatchObject({ type: "docs", doc: { id: "d1" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("403 属确定性失败：不重连（未共享会话）", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    const handle = subscribeEvents("/api/chat/conversations/c1/events", {
      onEvent: () => {},
      reconnectMs: 5,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it("stop 之后不再把帧派发给消费者", async () => {
    const sink: { push: ((chunk: string) => void) | null } = { push: null };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        sink.push = (chunk: string) => {
          try {
            controller.enqueue(enc.encode(chunk));
          } catch {
            /* 流已关闭 */
          }
        };
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

    const events: unknown[] = [];
    const handle = subscribeEvents("/api/team/presence/events", {
      onEvent: (e) => events.push(e),
      reconnectMs: 0,
    });
    await vi.waitFor(() => expect(sink.push).not.toBeNull());

    sink.push?.('data: {"type":"presence","online":[]}\n\n');
    await vi.waitFor(() => expect(events).toHaveLength(1));

    handle.stop();
    sink.push?.('data: {"type":"presence","online":[]}\n\n');
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(1);
  });

  it("网络中断后触发 onError 并按 reconnectMs 自动重连恢复事件", async () => {
    const openBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"type":"presence","online":[]}\n\n'));
      },
    });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue(new Response(openBody, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const events: Record<string, unknown>[] = [];
    const onOpen = vi.fn();
    const onError = vi.fn();
    const handle = subscribeEvents("/api/team/presence/events", {
      onEvent: (e) => events.push(e),
      onOpen,
      onError,
      reconnectMs: 5,
    });

    try {
      await vi.waitFor(() => expect(events).toHaveLength(1), { interval: 5 });
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      handle.stop();
    }
  });

  it("流正常结束也进入重连；onError 中 stop() 可阻止再次连接", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(responseWith(['data: {"type":"message","id":"m1"}\n\n']));
    vi.stubGlobal("fetch", fetchMock);

    let handle: { stop: () => void } | null = null;
    const onError = vi.fn(() => handle?.stop());
    handle = subscribeEvents("/api/chat/conversations/c1/events", {
      onEvent: () => {},
      onError,
      reconnectMs: 5,
    });

    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1), { interval: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      handle.stop();
    }
  });

  it("404 不重连也不触发 onError；500 进入错误重连流程", async () => {
    const onError = vi.fn();
    const fetch404 = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch404);
    const h404 = subscribeEvents("/api/missing", { onEvent: () => {}, onError, reconnectMs: 5 });
    await new Promise((r) => setTimeout(r, 25));
    expect(fetch404).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    h404.stop();

    const fetch500 = vi.fn().mockResolvedValue(responseWith([], 500));
    vi.stubGlobal("fetch", fetch500);
    let h500: { stop: () => void } | null = null;
    const onError500 = vi.fn(() => h500?.stop());
    h500 = subscribeEvents("/api/error", { onEvent: () => {}, onError: onError500, reconnectMs: 5 });
    await vi.waitFor(() => expect(onError500).toHaveBeenCalledTimes(1), { interval: 5 });
    await new Promise((r) => setTimeout(r, 15));
    expect(fetch500).toHaveBeenCalledTimes(1);
    h500.stop();
  });

  it("401 跳登录且不重连（使用默认 reconnectMs 分支）", async () => {
    const location = { href: "" };
    vi.stubGlobal("window", { location });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const handle = subscribeEvents("/api/auth-required", { onEvent: () => {} });
    await vi.waitFor(() => expect(location.href).toBe("/login"), { interval: 5 });
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it("stop() 会 abort 进行中的 fetch 且不把主动中断当成错误重连", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const onError = vi.fn();
    const handle = subscribeEvents("/api/slow", { onEvent: () => {}, onError, reconnectMs: 5 });
    handle.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
