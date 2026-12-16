// Batch 3「可观测与门禁」：SSE 稳定性回归。
// presence 流此前没有空闲超时、没有关闭代理缓冲的响应头；这里锁定三条流统一的
// 行为：X-Accel-Buffering: no、按空闲计时收尾、超时后释放订阅与在线计数。
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: async () => ({
    id: "usr_presence",
    name: "Presence",
    email: "presence@example.com",
    role: "member",
    workspaceId: "ws_default",
  }),
}));

import { GET } from "@/app/api/team/presence/events/route";
import { getOnlineUsers } from "@/lib/realtime/presence";

const URL = "http://localhost/api/team/presence/events";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/team/presence/events", () => {
  it("响应头关闭代理缓冲（SSE 逐帧下发）", async () => {
    const res = await GET(new Request(URL));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    await res.body?.cancel();
    await vi.waitFor(() =>
      expect(getOnlineUsers("ws_default").some((u) => u.userId === "usr_presence")).toBe(false)
    );
  });

  it("空闲超时：下发 presence 收尾帧后关流，并释放订阅与在线计数", async () => {
    // 1s 空闲后收尾（心跳间隔默认 30s，先于心跳触发）
    vi.stubEnv("PRESENCE_STREAM_TIMEOUT_SECONDS", "1");
    const res = await GET(new Request(URL));
    const body = await res.text();

    const frames = body.split("\n\n").filter((f) => f.startsWith("data:"));
    // init 快照 +（connect 广播的快照）+ 超时收尾帧；全部复用既有 presence 事件，
    // 不新增事件类型。
    expect(frames.length).toBeGreaterThanOrEqual(2);
    for (const frame of frames) expect(frame).toContain('"type":"presence"');
    expect(frames[frames.length - 1]).toContain('"type":"presence"');

    // close 走到 handler 的 cleanup：unsubscribe + leave()（该用户不再在线）
    expect(getOnlineUsers("ws_default").some((u) => u.userId === "usr_presence")).toBe(false);
  }, 10_000);
});
