// 内存读路径规模快照：只读 globalThis store，未初始化必须记 0。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getStoreFootprint } from "@/lib/db/footprint";

const STORE_KEYS = [
  "__KAI_USER_STORE__",
  "__KAI_KB_STORE__",
  "__KAI_CHAT_STORE__",
  "__KAI_AGENT_STORE__",
  "__KAI_MODEL_STORE__",
  "__KAI_NOTIF_STORE__",
  "__KAI_TEAM_STORE__",
  "__KAI_WORKSPACE_STORE__",
  "__KAI_APIKEY_STORE__",
  "__KAI_WEBHOOK_STORE__",
  "__KAI_GRAPH_STORE__",
  "__KAI_UPLOAD_STORE__",
];

const g = globalThis as Record<string, unknown>;

beforeEach(() => {
  for (const key of STORE_KEYS) delete g[key];
});

afterEach(() => {
  for (const key of STORE_KEYS) delete g[key];
});

describe("getStoreFootprint", () => {
  it("store 未初始化时全为 0", () => {
    expect(getStoreFootprint()).toEqual({
      users: 0,
      kbs: 0,
      docs: 0,
      conversations: 0,
      agentTasks: 0,
      modelConfigs: 0,
      notifications: 0,
      teamMembers: 0,
      workspaces: 0,
      apiKeys: 0,
      webhookSubscriptions: 0,
      kgEntities: 0,
      kgRelations: 0,
      uploadSessions: 0,
      total: 0,
    });
  });

  it("按各 store 的真实形状统计（Map / 分组 Map / 嵌套 Map）", () => {
    g.__KAI_USER_STORE__ = { users: new Map([["u1", {}]]) };
    g.__KAI_KB_STORE__ = {
      kbs: new Map([
        ["k1", {}],
        ["k2", {}],
      ]),
      docs: new Map([["d1", {}]]),
    };
    g.__KAI_NOTIF_STORE__ = {
      notificationsByUser: new Map([
        ["u1", [{}, {}]],
        ["u2", [{}]],
      ]),
    };
    g.__KAI_MODEL_STORE__ = new Map([["u1", new Map([["m1", {}]])]]);
    g.__KAI_WORKSPACE_STORE__ = new Map([["ws_default", {}]]);

    const fp = getStoreFootprint();
    expect(fp.users).toBe(1);
    expect(fp.kbs).toBe(2);
    expect(fp.docs).toBe(1);
    expect(fp.notifications).toBe(3);
    expect(fp.modelConfigs).toBe(1);
    expect(fp.workspaces).toBe(1);
    expect(fp.total).toBe(1 + 2 + 1 + 3 + 1 + 1);
  });
});
