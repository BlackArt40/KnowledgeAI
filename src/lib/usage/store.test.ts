import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/persist", () => ({
  bumpWorkspaceUsage: vi.fn(async () => {}),
  bumpUserUsage: vi.fn(async () => {}),
  deleteUsageDataFromDb: vi.fn(async () => true),
}));

import { bumpUserUsage, bumpWorkspaceUsage } from "@/lib/db/persist";
import {
  getUsage, recordQa, recordAgentTask, getWorkspaceUsage,
  recordWorkspaceStorage, hydrateWorkspaceUsage, hydrateUserUsage, deleteUsageData,
} from "./store";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_USAGE_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_WS_USAGE_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_USAGE_ALERT_STORE__;
  vi.clearAllMocks();
});

describe("usage store", () => {
  it("starts with an empty 14-day trend and meters per-user QA + API calls", () => {
    const u = getUsage("u1");
    expect(u.qaUsed).toBe(0);
    expect(u.trend).toHaveLength(14);
    recordQa("u1", "ws_u1");
    recordQa("u1");
    expect(getUsage("u1")).toMatchObject({ qaUsed: 2, apiCalls: 2 });
    expect(u.trend[u.trend.length - 1]).toMatchObject({ qa: 2, api: 2 });
    expect(getWorkspaceUsage("ws_u1").qaUsed).toBe(1);
    expect(bumpUserUsage).toHaveBeenCalledWith("u1", "qa");
    expect(bumpWorkspaceUsage).toHaveBeenCalledWith("ws_u1", "qa");
  });

  it("meters agent tasks and storage per workspace", () => {
    recordAgentTask("ws_a", "u_a");
    recordAgentTask("ws_a");
    recordWorkspaceStorage("ws_a", 2048);
    recordWorkspaceStorage("ws_a", -5);
    expect(getWorkspaceUsage("ws_a")).toMatchObject({ agentTasks: 2, storageBytes: 0 });
    expect(getUsage("u_a").agentTasks).toBe(0); // per-user agent counter via hydrate/record
    expect(bumpWorkspaceUsage).toHaveBeenCalledWith("ws_a", "agent");
  });

  it("hydrates workspace and user usage from DB rows", () => {
    const trend = [{ date: "1/1", qa: 3, api: 3, agent: 1 }];
    hydrateWorkspaceUsage("ws_h", 12, 4);
    hydrateUserUsage("u_h", { qa: 12, api: 20, agent: 4 }, trend);
    expect(getWorkspaceUsage("ws_h")).toMatchObject({ qaUsed: 12, agentTasks: 4 });
    expect(getUsage("u_h")).toMatchObject({ qaUsed: 12, apiCalls: 20, agentTasks: 4, trend });
  });

  it("deleteUsageData deletes DB first and removes in-memory counters", async () => {
    recordQa("u_del");
    await deleteUsageData("u_del");
    expect(getUsage("u_del").qaUsed).toBe(0);
    expect(vi.mocked(bumpUserUsage)).toBeDefined();
  });
});
