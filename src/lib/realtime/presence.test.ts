import { describe, expect, it } from "vitest";
import { subscribe } from "./bus";
import {
  connectPresence,
  getOnlineUsers,
  isOnline,
  presenceChannel,
  touchPresence,
} from "./presence";

interface PresenceEvent {
  type: string;
  online: Array<{ userId: string; name: string }>;
}

const WS = "ws_presence_a";
const OTHER_WS = "ws_presence_b";

describe("presence", () => {
  it("多标签页共享一个在线条目，关闭最后一条才离线，并全量广播", () => {
    const events: PresenceEvent[] = [];
    const unsubscribe = subscribe(presenceChannel(WS), (event) => {
      events.push(event as PresenceEvent);
    });

    const first = connectPresence("u_presence_tabs", "张三", "z@example.com", WS);
    const second = connectPresence("u_presence_tabs", "张三", "z@example.com", WS);
    expect(getOnlineUsers(WS).filter((u) => u.userId === "u_presence_tabs")).toHaveLength(1);
    expect(isOnline("u_presence_tabs", WS)).toBe(true);

    first();
    expect(isOnline("u_presence_tabs", WS)).toBe(true); // 另一个标签页还开着

    second();
    expect(isOnline("u_presence_tabs", WS)).toBe(false);
    expect(
      events.some((e) => e.online?.some((u) => u.userId === "u_presence_tabs"))
    ).toBe(true);
    expect(
      events.at(-1)?.online.some((u) => u.userId === "u_presence_tabs")
    ).toBe(false);

    unsubscribe();
  });

  it("touch 只续期，不重复登记用户", () => {
    const leave = connectPresence("u_presence_touch", "李四", "l@example.com", WS);
    touchPresence("u_presence_touch", WS);
    expect(getOnlineUsers(WS).filter((u) => u.userId === "u_presence_touch")).toHaveLength(1);
    touchPresence("u_presence_missing", WS); // 未登记的 id 是 no-op
    leave();
  });

  it("按工作区隔离在线列表与广播（跨租户不可见）", () => {
    const eventsA: PresenceEvent[] = [];
    const eventsB: PresenceEvent[] = [];
    const unsubA = subscribe(presenceChannel(WS), (event) => eventsA.push(event as PresenceEvent));
    const unsubB = subscribe(presenceChannel(OTHER_WS), (event) => eventsB.push(event as PresenceEvent));

    const leaveA = connectPresence("u_presence_tenant_a", "租户A成员", "a@example.com", WS);
    const leaveB = connectPresence("u_presence_tenant_b", "租户B成员", "b@example.com", OTHER_WS);

    expect(getOnlineUsers(WS).map((u) => u.userId)).toEqual(["u_presence_tenant_a"]);
    expect(getOnlineUsers(OTHER_WS).map((u) => u.userId)).toEqual(["u_presence_tenant_b"]);
    expect(isOnline("u_presence_tenant_b", WS)).toBe(false);
    // A 的工作区频道绝不能收到 B 成员（含姓名/邮箱）的广播。
    expect(JSON.stringify(eventsA)).not.toContain("u_presence_tenant_b");
    expect(JSON.stringify(eventsA)).not.toContain("b@example.com");
    expect(JSON.stringify(eventsB)).not.toContain("u_presence_tenant_a");
    expect(JSON.stringify(eventsB)).not.toContain("a@example.com");

    leaveA();
    leaveB();
    unsubA();
    unsubB();
  });
});
