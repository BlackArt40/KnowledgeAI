import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceList } from "@/api/workspaces";

const mocks = vi.hoisted(() => ({
  fetchWorkspaces: vi.fn(),
}));

vi.mock("@/api/workspaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/workspaces")>()),
  fetchWorkspaces: mocks.fetchWorkspaces,
}));

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

async function loadStore() {
  return import("./workspace-store");
}

describe("workspace-store plan state", () => {
  it("tracks active workspace plan and only shows upgrade CTA on known free plan", async () => {
    const store = await loadStore();
    expect(store.currentPlan.value).toBe("");
    expect(store.onFreePlan.value).toBe(false);
    expect(store.workspacesLoaded.value).toBe(false);

    const list: WorkspaceList = {
      currentName: "免费空间",
      workspaces: [
        { id: "ws1", name: "专业空间", plan: "pro", active: false },
        { id: "ws2", name: "免费空间", plan: "free", active: true },
      ],
    };
    mocks.fetchWorkspaces.mockResolvedValueOnce(list);
    await store.refreshWorkspaces();
    expect(store.currentWorkspaceName.value).toBe("免费空间");
    expect(store.workspacesLoaded.value).toBe(true);
    expect(store.currentPlan.value).toBe("free");
    expect(store.onFreePlan.value).toBe(true);

    mocks.fetchWorkspaces.mockResolvedValueOnce({
      currentName: "专业空间",
      workspaces: [{ id: "ws3", name: "专业空间", plan: "pro", active: true }],
    });
    await store.refreshWorkspaces();
    expect(store.currentPlan.value).toBe("pro");
    expect(store.onFreePlan.value).toBe(false);
  });

  it("falls back to the first workspace when none is marked active", async () => {
    mocks.fetchWorkspaces.mockResolvedValueOnce({
      workspaces: [{ id: "ws-first", name: "默认空间", plan: "enterprise", active: false }],
    });
    const store = await loadStore();
    await store.refreshWorkspaces();
    expect(store.currentPlan.value).toBe("enterprise");
    expect(store.onFreePlan.value).toBe(false);

    mocks.fetchWorkspaces.mockResolvedValueOnce({ workspaces: [] });
    await store.refreshWorkspaces();
    expect(store.currentPlan.value).toBe("");
    expect(store.onFreePlan.value).toBe(false);
  });

  it("keeps previous state on refresh failure and defaults missing arrays safely", async () => {
    mocks.fetchWorkspaces.mockResolvedValueOnce({
      currentName: "免费",
      workspaces: [{ id: "ws1", name: "免费", plan: "free", active: true }],
    });
    const store = await loadStore();
    await store.refreshWorkspaces();
    expect(store.onFreePlan.value).toBe(true);

    mocks.fetchWorkspaces.mockRejectedValueOnce(new Error("offline"));
    await store.refreshWorkspaces();
    expect(store.onFreePlan.value).toBe(true);
    expect(store.currentWorkspaceName.value).toBe("免费");

    mocks.fetchWorkspaces.mockResolvedValueOnce({
      workspaces: undefined,
      currentName: undefined,
    } as unknown as WorkspaceList);
    await store.refreshWorkspaces();
    expect(store.workspaceList.value).toEqual([]);
    expect(store.currentWorkspaceName.value).toBe("");
    expect(store.currentPlan.value).toBe("");
    expect(store.onFreePlan.value).toBe(false);
  });
});
