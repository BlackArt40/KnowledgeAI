// Regression net: tenant resolution + personal workspace.
//
// A self-registered account used to get NO workspace, so `resolveWorkspace`
// fell back to `ws_default`; because an unnamed KB defaults to "view" access,
// a brand-new user could read every non-private KB of the default org.
import { describe, it, expect, beforeEach } from "vitest";
import {
  DEFAULT_WORKSPACE_ID,
  createWorkspace,
  deleteWorkspacesOwnedBy,
  ensurePersonalWorkspace,
  getDefaultWorkspace,
  listOwnedWorkspaces,
  listWorkspaces,
  removeMemberEverywhere,
  resolveWorkspace,
  workspaceOf,
} from "./store";

const NEW_EMAIL = "newbie@example.com";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_MEMBER_STORE__;
});

describe("workspace store bootstrap", () => {
  it("seeds the default workspace with the demo members", () => {
    const ws = getDefaultWorkspace();
    expect(ws.id).toBe(DEFAULT_WORKSPACE_ID);
    expect(ws.memberIds).toContain("usr_owner");
  });
});

describe("resolveWorkspace", () => {
  it("keeps an explicit member workspace", () => {
    const ws = resolveWorkspace("usr_owner", DEFAULT_WORKSPACE_ID)!;
    expect(ws.id).toBe(DEFAULT_WORKSPACE_ID);
  });

  it("ignores an explicit workspace the user is not a member of", () => {
    const other = ensurePersonalWorkspace({
      ownerId: "usr_other",
      ownerEmail: "other@example.com",
      ownerName: "别人",
    })!;
    // The demo owner is not a member of the other user's workspace.
    const resolved = resolveWorkspace("usr_owner", other.id)!;
    expect(resolved.id).not.toBe(other.id);
  });

  it("falls back to the default workspace for demo members", () => {
    expect(resolveWorkspace("usr_owner")!.id).toBe(DEFAULT_WORKSPACE_ID);
    expect(resolveWorkspace("usr_viewer")!.id).toBe(DEFAULT_WORKSPACE_ID);
  });

  it("keeps the default workspace for a member who ALSO owns another one", () => {
    // Regression: an earlier version of the fix preferred "any owned
    // workspace", which silently moved every demo user (they create extra
    // workspaces during the acceptance run) out of ws_default whenever no
    // workspace cookie was present.
    createWorkspace({
      name: "额外工作区",
      ownerId: "usr_owner",
      ownerName: "张明",
    });
    expect(resolveWorkspace("usr_owner")!.id).toBe(DEFAULT_WORKSPACE_ID);
    // ...but an explicitly requested, joined workspace still wins.
    const extra = listOwnedWorkspaces("usr_owner").find((w) => w.id !== DEFAULT_WORKSPACE_ID)!;
    expect(resolveWorkspace("usr_owner", extra.id)!.id).toBe(extra.id);
  });

  it("prefers the user's OWN workspace over the shared default", () => {
    const personal = ensurePersonalWorkspace({
      ownerId: "usr_new",
      ownerEmail: NEW_EMAIL,
      ownerName: "新用户",
    })!;
    const resolved = resolveWorkspace("usr_new")!;
    expect(resolved.id).toBe(personal.id);
    expect(resolved.id).not.toBe(DEFAULT_WORKSPACE_ID);
  });

  it("a newly registered user is NOT a member of the default workspace", () => {
    ensurePersonalWorkspace({ ownerId: "usr_new", ownerEmail: NEW_EMAIL, ownerName: "新用户" });
    expect(workspaceOf(DEFAULT_WORKSPACE_ID, "usr_new")).toBe(false);
  });
});

describe("ensurePersonalWorkspace", () => {
  it("creates exactly one personal workspace", () => {
    const first = ensurePersonalWorkspace({
      ownerId: "usr_new",
      ownerEmail: NEW_EMAIL,
      ownerName: "新用户",
    });
    const second = ensurePersonalWorkspace({
      ownerId: "usr_new",
      ownerEmail: NEW_EMAIL,
      ownerName: "新用户",
    });
    expect(first).not.toBeNull();
    expect(second!.id).toBe(first!.id);
    expect(listOwnedWorkspaces("usr_new").length).toBe(1);
  });

  it("registers the owner as a member and names the workspace", () => {
    const ws = ensurePersonalWorkspace({
      ownerId: "usr_new",
      ownerEmail: "Newbie@Example.com",
      ownerName: "新用户",
    })!;
    expect(ws.memberIds).toEqual(["usr_new"]);
    expect(ws.plan).toBe("free");
    expect(ws.name).toBe("新用户 的工作区");
    expect(listWorkspaces("usr_new").map((w) => w.id)).toContain(ws.id);
  });

  it("falls back to a generic display name without email/name", () => {
    expect(ensurePersonalWorkspace({ ownerId: "usr_x", ownerEmail: "  " })?.name).toBe("用户 的工作区");
  });
});

describe("admin 删号的数据清理", () => {
  it("deleteWorkspacesOwnedBy 删掉个人租户但保留默认工作区", async () => {
    createWorkspace({
      name: "临时租户",
      ownerId: "usr_temp",
      ownerName: "临时",
    });
    await expect(deleteWorkspacesOwnedBy("usr_temp")).resolves.toBe(1);
    expect(listOwnedWorkspaces("usr_temp")).toHaveLength(0);
    // 默认租户归 owner，不受影响
    expect(getDefaultWorkspace().id).toBe(DEFAULT_WORKSPACE_ID);
    expect(getDefaultWorkspace().ownerId).toBe("usr_owner");
    // 幂等：再删一次不会再计数
    await expect(deleteWorkspacesOwnedBy("usr_temp")).resolves.toBe(0);
  });

  it("removeMemberEverywhere 从所有工作区移除该用户 id", async () => {
    const ws = createWorkspace({
      name: "共享租户",
      ownerId: "usr_owner",
      ownerName: "Owner",
      memberIds: ["usr_viewer"],
    });
    expect(ws.memberIds).toContain("usr_viewer");
    await expect(removeMemberEverywhere("usr_viewer")).resolves.toBeGreaterThanOrEqual(1);
    expect(listWorkspaces("usr_viewer").map((w) => w.id)).not.toContain(ws.id);
  });
});
