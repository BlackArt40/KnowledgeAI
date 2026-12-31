import { afterEach, describe, expect, it, vi } from "vitest";

interface PresenceCallbacks {
  onOpen?: () => void;
  onError?: () => void;
  onEvent: (event: Record<string, unknown>) => void;
}

const mocks = vi.hoisted(() => ({
  subscribeEvents: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("@/lib/infra/event-stream", () => ({
  subscribeEvents: mocks.subscribeEvents,
}));

async function loadPresence() {
  return import("./presence");
}

afterEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

describe("usePresence shared stream state", () => {
  it("shares one stream by reference count and resets state on last stop", async () => {
    let callbacks: PresenceCallbacks | undefined;
    mocks.subscribeEvents.mockImplementation((_path: string, cb: PresenceCallbacks) => {
      callbacks = cb;
      return { stop: mocks.stop };
    });
    const mod = await loadPresence();
    const first = mod.usePresence();
    const second = mod.usePresence();

    first.start();
    second.start();
    expect(mocks.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(mocks.subscribeEvents.mock.calls[0][0]).toBe("/api/team/presence/events");

    callbacks?.onOpen?.();
    expect(first.connected.value).toBe(true);
    expect(second.connected.value).toBe(true);

    callbacks?.onEvent({
      type: "presence",
      online: [{ userId: "u1", name: "一" }, { userId: "u2" }],
    });
    expect(first.online.value).toHaveLength(2);

    callbacks?.onEvent({ type: "presence", online: "not-array" });
    callbacks?.onEvent({ type: "other", online: [] });
    expect(first.online.value).toHaveLength(2);

    callbacks?.onError?.();
    expect(first.connected.value).toBe(false);

    first.stop();
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(first.online.value).toHaveLength(2);

    second.stop();
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(second.online.value).toEqual([]);
    expect(second.connected.value).toBe(false);

    // 多余 stop 幂等，不会把计数降到负数或重复触发底层关闭。
    second.stop();
    expect(mocks.stop).toHaveBeenCalledTimes(1);

    // 全部释放后可重新订阅。
    first.start();
    expect(mocks.subscribeEvents).toHaveBeenCalledTimes(2);
    expect(first.connected.value).toBe(false);
    first.stop();
  });
});
