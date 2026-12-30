// Workspace resolution is the tenant boundary every request
// crosses — each fallback step in resolveWorkspace() is asserted here so a
// Reorder cannot silently move a user into another tenant (the bug class).
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WORKSPACE_ID,
  addWorkspaceMember,
  createWorkspace,
  deleteWorkspacesOwnedBy,
  effectiveWorkspacePlan,
  ensurePersonalWorkspace,
  getDefaultWorkspace,
  listAllWorkspaces,
  listOwnedWorkspaces,
  listWorkspaces,
  removeMemberEverywhere,
  resolveWorkspace,
  setWorkspacePlan,
  updateWorkspace,
  workspaceOf,
} from "@/lib/workspace/store";

const STORE_KEY = "__KAI_WORKSPACE_STORE__";
const MEMBER_STORE_KEY = "__KAI_WORKSPACE_MEMBER_STORE__";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STORE_KEY];
  delete (globalThis as Record<string, unknown>)[MEMBER_STORE_KEY];
});

describe("resolveWorkspace", () => {
  it("honours an explicitly requested workspace the user belongs to", () => {
    const ws = createWorkspace({
      name: "市场部",
      ownerId: "usr_owner",
      ownerName: "张明",
    });

    expect(resolveWorkspace("usr_owner", ws.id)!.id).toBe(ws.id);
  });

  it("ignores a requested workspace the user is not a member of", () => {
    const foreign = createWorkspace({
      name: "外部租户",
      ownerId: "usr_admin",
      ownerName: "李芳",
    });

    const resolved = resolveWorkspace("usr_owner", foreign.id);
    expect(resolved!.id).toBe(DEFAULT_WORKSPACE_ID);
  });

  it("prefers the default workspace over a workspace the user owns", () => {
    // Demo users keep resolving to ws_default when no cookie is present,
    // even after creating their own workspace.
    const own = createWorkspace({
      name: "我的空间",
      ownerId: "usr_owner",
      ownerName: "张明",
    });

    const resolved = resolveWorkspace("usr_owner");
    expect(resolved!.id).toBe(DEFAULT_WORKSPACE_ID);
    expect(resolved!.id).not.toBe(own.id);
  });

  it("falls back to a workspace the user owns when they are outside the default", () => {
    const mine = createWorkspace({
      name: "独立租户",
      ownerId: "usr_solo",
      ownerName: "Solo",
    });

    expect(resolveWorkspace("usr_solo")!.id).toBe(mine.id);
  });

  it("falls back to a workspace the user is a member of", async () => {
    const team = createWorkspace({
      name: "客户团队",
      ownerId: "usr_admin",
      ownerName: "李芳",
    });
    await addWorkspaceMember(team.id, "usr_guest");

    expect(resolveWorkspace("usr_guest")!.id).toBe(team.id);
  });

  it("keys membership by userId only (no email lookup)", () => {
    const ws = createWorkspace({
      name: "按 userId 授权",
      ownerId: "usr_admin",
      ownerName: "李芳",
      memberIds: ["usr_viewer"],
    });
    expect(workspaceOf(ws.id, "usr_viewer")).toBe(true);
    expect(workspaceOf(ws.id, "viewer@knowledgeai.dev")).toBe(false);
    expect(resolveWorkspace("usr_viewer", ws.id)?.id).toBe(ws.id);
  });

  it("returns null when the user belongs nowhere (never the shared default)", () => {
    // 最后一级兜底曾无条件返回 ws_default，使"无成员关系"
    // 的账号自动成为共享租户成员并可读其全部非 private KB。现在必须失败关闭。
    expect(resolveWorkspace("usr_ghost")).toBeNull();
  });
});

describe("workspace queries", () => {
  it("lists the workspaces a user belongs to, newest first", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const older = createWorkspace({
      name: "早期空间",
      ownerId: "usr_owner",
      ownerName: "张明",
    });
    vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
    const newer = createWorkspace({
      name: "新建空间",
      ownerId: "usr_owner",
      ownerName: "张明",
    });

    const list = listWorkspaces("usr_owner");
    expect(list.map((w) => w.id)).toEqual([newer.id, older.id, DEFAULT_WORKSPACE_ID]);
    vi.useRealTimers();
  });

  it("lists the workspaces a user owns", () => {
    const mine = createWorkspace({
      name: "我的租户",
      ownerId: "usr_solo",
      ownerName: "Solo",
    });

    expect(listOwnedWorkspaces("usr_solo").map((w) => w.id)).toEqual([mine.id]);
    // The seeded default tenant is owned by the demo owner.
    expect(listOwnedWorkspaces("usr_owner").map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID]);
    expect(listOwnedWorkspaces("usr_nobody")).toEqual([]);
  });

  it("answers membership per workspace", () => {
    expect(workspaceOf(DEFAULT_WORKSPACE_ID, "usr_viewer")).toBe(true);
    expect(workspaceOf(DEFAULT_WORKSPACE_ID, "usr_ghost")).toBe(false);
    expect(workspaceOf("ws_missing", "usr_viewer")).toBe(false);
  });

  it("updates plan and brand colour", () => {
    expect(setWorkspacePlan(DEFAULT_WORKSPACE_ID, "enterprise")?.plan).toBe("enterprise");
    expect(updateWorkspace(DEFAULT_WORKSPACE_ID, { brandColor: "#123456" })?.brandColor).toBe("#123456");
    expect(setWorkspacePlan("ws_missing", "pro")).toBeUndefined();
    expect(updateWorkspace("ws_missing", { brandColor: "#000000" })).toBeUndefined();
  });

  it("lists every workspace for the admin console", () => {
    createWorkspace({
      name: "统计用空间",
      ownerId: "usr_solo",
      ownerName: "Solo",
    });

    const all = listAllWorkspaces();
    expect(all.length).toBe(2);
    expect(all.map((w) => w.name)).toEqual(
      expect.arrayContaining([getDefaultWorkspace().name, "统计用空间"])
    );
  });

  it("creates a personal workspace once and reuses it afterwards", () => {
    const first = ensurePersonalWorkspace({
      ownerId: "usr_new",
      ownerName: "新用户",
    });
    const second = ensurePersonalWorkspace({
      ownerId: "usr_new",
      ownerName: "新用户",
    });

    expect(first).not.toBeNull();
    expect(second?.id).toBe(first!.id);
    expect(first!.name).toBe("新用户 的工作区");
    expect(first!.memberIds).toEqual(["usr_new"]);
    // Membership is keyed by userId; email is only a display fallback.
    expect(ensurePersonalWorkspace({ ownerId: "usr_x", ownerEmail: "  " })?.name).toBe("用户 的工作区");
  });

  it("resolves the plan from the kai-workspace cookie", () => {
    const own = createWorkspace({
      name: "自建空间",
      ownerId: "usr_owner",
      ownerName: "张明",
    });
    setWorkspacePlan(own.id, "enterprise");

    const req = new Request("http://localhost/x", { headers: { cookie: `kai-workspace=${own.id}` } });
    expect(effectiveWorkspacePlan(req, { id: "usr_owner" })).toBe("enterprise");

    const noCookie = new Request("http://localhost/x");
    expect(effectiveWorkspacePlan(noCookie, { id: "usr_owner" })).toBe("pro");
  });
});

describe("workspace housekeeping", () => {
  it("never deletes the default workspace", async () => {
    const own = createWorkspace({
      name: "临时",
      ownerId: "usr_owner",
      ownerName: "张明",
    });

    const removed = await deleteWorkspacesOwnedBy("usr_owner");

    expect(removed).toBe(1);
    expect(getDefaultWorkspace().id).toBe(DEFAULT_WORKSPACE_ID);
    expect(resolveWorkspace("usr_owner")!.id).toBe(DEFAULT_WORKSPACE_ID);
    expect(own.id).not.toBe(DEFAULT_WORKSPACE_ID);
  });

  it("removes a deleted member from every workspace", async () => {
    const team = createWorkspace({
      name: "客户团队",
      ownerId: "usr_admin",
      ownerName: "李芳",
      memberIds: ["usr_viewer"],
    });

    const touched = await removeMemberEverywhere("usr_viewer");

    expect(touched).toBe(2); // ws_default + the new team
    expect(getDefaultWorkspace().memberIds).not.toContain("usr_viewer");
    // 移出全部工作区后不再"落回"默认租户（失败关闭）。
    expect(resolveWorkspace("usr_viewer")).toBeNull();
    expect(team.memberIds).not.toContain("usr_viewer");
  });
});
