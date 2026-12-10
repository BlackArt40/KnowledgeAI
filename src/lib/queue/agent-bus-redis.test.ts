// Redis 事件总线（agent-bus-redis）：纯单测，用假 ioredis 顶掉真实客户端。
//
// 该模块在单测门槛里一直是 0%，因为它「需要 Redis 服务」。实际上它只是 ioredis
// 的薄封装（publish / subscribe / 消息分发 / 引用计数退订），把 ioredis 换成假类
// 就能覆盖全部逻辑，不必在 CI 里加 Redis service。
//
// 模块级单例（_publisher / _subscriber / subscriberChannels）会跨用例残留，
// 所以每条用例都 resetModules 后重新 import。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  class FakeRedis {
    static instances: FakeRedis[] = [];
    url: string;
    opts: unknown;
    published: { channel: string; message: string }[] = [];
    subscribed: string[] = [];
    unsubscribed: string[] = [];
    disconnects = 0;
    private listeners = new Map<string, Listener[]>();

    constructor(url: string, opts?: unknown) {
      this.url = url;
      this.opts = opts;
      FakeRedis.instances.push(this);
    }
    publish(channel: string, message: string): Promise<number> {
      this.published.push({ channel, message });
      return Promise.resolve(1);
    }
    subscribe(...channels: string[]): Promise<number> {
      this.subscribed.push(...channels);
      return Promise.resolve(channels.length);
    }
    unsubscribe(...channels: string[]): Promise<number> {
      this.unsubscribed.push(...channels);
      return Promise.resolve(channels.length);
    }
    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }
    disconnect(): void {
      this.disconnects += 1;
    }
    duplicate(): FakeRedis {
      return new FakeRedis(this.url, this.opts);
    }
    /** 模拟服务端推来一条 pub/sub 消息。 */
    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
  }
  return { FakeRedis };
});

vi.mock("ioredis", () => ({ default: fake.FakeRedis }));

type Bus = typeof import("./agent-bus-redis");
let bus: Bus;

/**
 * 模块级单例（publisher / subscriber / 频道表）要按用例重置，所以每条用例
 * 都 resetModules 后重新 import；doMock 必须紧贴这次 import，否则 resetModules
 * 会把 hoisted 的 mock 一起清掉，真的 ioredis 就会去连 localhost（表现为 30s 超时）。
 */
async function loadBus(withRedis = true): Promise<Bus> {
  vi.resetModules();
  vi.doMock("ioredis", () => {
    if (!withRedis) throw new Error("not installed");
    return { default: fake.FakeRedis };
  });
  return (await import("./agent-bus-redis")) as Bus;
}

beforeEach(async () => {
  fake.FakeRedis.instances = [];
  vi.stubEnv("REDIS_URL", "redis://localhost:6379/0");
  bus = await loadBus();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("ioredis");
  vi.resetModules();
});

describe("publishAgentEventRedis", () => {
  it("复用同一个 publisher 连接，并把原始字符串发到对应频道", async () => {
    await bus.publishAgentEventRedis("agent:task_1", '{"type":"step"}');
    await bus.publishAgentEventRedis("agent:task_2", '{"type":"done"}');

    expect(fake.FakeRedis.instances).toHaveLength(1);
    const pub = fake.FakeRedis.instances[0];
    expect(pub.url).toBe("redis://localhost:6379/0");
    expect(pub.opts).toMatchObject({ maxRetriesPerRequest: null });
    expect(pub.published).toEqual([
      { channel: "agent:task_1", message: '{"type":"step"}' },
      { channel: "agent:task_2", message: '{"type":"done"}' },
    ]);
  });

  it("ioredis 不可用时报错而不是静默吞掉", async () => {
    const isolated = await loadBus(false);

    await expect(isolated.publishAgentEventRedis("agent:x", "{}")).rejects.toThrow(
      "redis publisher unavailable"
    );
  });
});

describe("subscribeAgentEventsRedis", () => {
  it("同一 taskId 的多个监听器只订阅一次，最后一个退订时才 unsubscribe", async () => {
    const a = vi.fn();
    const b = vi.fn();

    const offA = await bus.subscribeAgentEventsRedis("task_1", a);
    const offB = await bus.subscribeAgentEventsRedis("task_1", b);

    // 只有 subscriber 会建连接（publisher 在 publish 时才建）；频道只订阅一次
    expect(fake.FakeRedis.instances).toHaveLength(1);
    const sub = fake.FakeRedis.instances[0];
    expect(sub.subscribed).toEqual(["agent:task_1"]);

    await offA();
    expect(sub.unsubscribed).toEqual([]); // 还有 b 在听

    await offB();
    expect(sub.unsubscribed).toEqual(["agent:task_1"]);
  });

  it("不同 taskId 各自订阅自己的频道", async () => {
    await bus.subscribeAgentEventsRedis("task_1", vi.fn());
    await bus.subscribeAgentEventsRedis("task_2", vi.fn());

    const sub = fake.FakeRedis.instances[0];
    expect(sub.subscribed).toEqual(["agent:task_1", "agent:task_2"]);
  });

  it("收到消息后按 taskId 分发给监听器", async () => {
    const onTask1 = vi.fn();
    const onTask2 = vi.fn();
    await bus.subscribeAgentEventsRedis("task_1", onTask1);
    await bus.subscribeAgentEventsRedis("task_2", onTask2);
    const sub = fake.FakeRedis.instances[0];

    sub.emit("message", "agent:task_1", JSON.stringify({ event: { type: "step", step: { role: "planner" } } }));

    expect(onTask1).toHaveBeenCalledWith({ type: "step", step: { role: "planner" } });
    expect(onTask2).not.toHaveBeenCalled();
  });

  it("非法 JSON、缺 event 字段、未知频道都被忽略", async () => {
    const cb = vi.fn();
    await bus.subscribeAgentEventsRedis("task_1", cb);
    const sub = fake.FakeRedis.instances[0];

    sub.emit("message", "agent:task_1", "not-json");
    sub.emit("message", "agent:task_1", JSON.stringify({ type: "step" })); // 没有 event 包装
    sub.emit("message", "agent:other", JSON.stringify({ event: { type: "end" } }));

    expect(cb).not.toHaveBeenCalled();
  });

  it("单个监听器抛错不影响其它监听器", async () => {
    const bad = vi.fn(() => {
      throw new Error("cb boom");
    });
    const good = vi.fn();
    await bus.subscribeAgentEventsRedis("task_1", bad);
    await bus.subscribeAgentEventsRedis("task_1", good);

    fake.FakeRedis.instances[0].emit("message", "agent:task_1", JSON.stringify({ event: { type: "end" } }));

    expect(bad).toHaveBeenCalled();
    expect(good).toHaveBeenCalledWith({ type: "end" });
  });

  it("退订函数被重复调用时不会二次 unsubscribe", async () => {
    const off = await bus.subscribeAgentEventsRedis("task_1", vi.fn());
    await off();
    await off(); // 频道记录已删除，直接返回

    const sub = fake.FakeRedis.instances[0];
    expect(sub.unsubscribed).toEqual(["agent:task_1"]);
  });

  it("ioredis 不可用时订阅报错", async () => {
    const isolated = await loadBus(false);

    await expect(isolated.subscribeAgentEventsRedis("task_1", vi.fn())).rejects.toThrow(
      "redis subscriber unavailable"
    );
  });
});
