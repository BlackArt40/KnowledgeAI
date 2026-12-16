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

const WS = "ws_presence";
const WS_OTHER = "ws_presence_other";

describe("presence", () => {
  it("多标签页共享一个在线条目，关闭最后一条才离线，并全量广播", () => {
    const events: PresenceEvent[] = [];
    const unsubscribe = subscribe(presenceChannel(WS), (event) => {
      events.push(event as PresenceEvent);
    });

    const first = connectPresence(WS, "u_presence_tabs", "张三", "z@example.com");
    const second = connectPresence(WS, "u_presence_tabs", "张三", "z@example.com");
    expect(getOnlineUsers(WS).filter((u) => u.userId === "u_presence_tabs")).toHaveLength(1);
    expect(isOnline(WS, "u_presence_tabs")).toBe(true);

    first();
    expect(isOnline(WS, "u_presence_tabs")).toBe(true); // 另一个标签页还开着

    second();
    expect(isOnline(WS, "u_presence_tabs")).toBe(false);
    expect(
      events.some((e) => e.online?.some((u) => u.userId === "u_presence_tabs"))
    ).toBe(true);
    expect(
      events.at(-1)?.online.some((u) => u.userId === "u_presence_tabs")
    ).toBe(false);

    unsubscribe();
  });

  it("touch 只续期，不重复登记用户", () => {
    const leave = connectPresence(WS, "u_presence_touch", "李四", "l@example.com");
    touchPresence(WS, "u_presence_touch");
    expect(getOnlineUsers(WS).filter((u) => u.userId === "u_presence_touch")).toHaveLength(1);
    touchPresence(WS, "u_presence_missing"); // 未登记的 id 是 no-op
    leave();
  });

  it("按 workspace 分桶：在线名单与广播事件都不跨租户", () => {
    const seenByOther: PresenceEvent[] = [];
    const unsubscribeOther = subscribe(presenceChannel(WS_OTHER), (event) => {
      seenByOther.push(event as PresenceEvent);
    });
    const seenByWs: PresenceEvent[] = [];
    const unsubscribeWs = subscribe(presenceChannel(WS), (event) => {
      seenByWs.push(event as PresenceEvent);
    });

    const leaveA = connectPresence(WS, "u_ws_a", "甲", "a@example.com");
    const leaveB = connectPresence(WS_OTHER, "u_ws_b", "乙", "b@example.com");

    // 各自的在线列表只包含本租户成员
    expect(getOnlineUsers(WS).map((u) => u.userId)).toEqual(["u_ws_a"]);
    expect(getOnlineUsers(WS_OTHER).map((u) => u.userId)).toEqual(["u_ws_b"]);
    expect(isOnline(WS, "u_ws_b")).toBe(false);
    expect(isOnline(WS_OTHER, "u_ws_a")).toBe(false);

    // B 的广播不会出现在 A 的频道，反之亦然（邮箱也随事件泄漏，必须隔离）
    expect(seenByWs.every((e) => e.online.every((u) => u.userId === "u_ws_a"))).toBe(true);
    expect(seenByOther.every((e) => e.online.every((u) => u.userId === "u_ws_b"))).toBe(true);
    expect(JSON.stringify(seenByWs)).not.toContain("b@example.com");
    expect(JSON.stringify(seenByOther)).not.toContain("a@example.com");

    leaveA();
    leaveB();
    unsubscribeWs();
    unsubscribeOther();
  });
});
