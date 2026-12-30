// Unit tests: team/store (members / roles / KB access inheritance).
import { describe, it, expect, beforeEach } from "vitest";
import {
  getTeam,
  updateTeam,
  listMembers,
  getMember,
  findMemberByEmail,
  findMemberByUserId,
  inviteMember,
  updateMemberRole,
  removeMember,
  listAudit,
  getKbAccess,
  setKbAccess,
  getKbMemberRole,
  setKbMemberRole,
  listKbMemberRoles,
  canViewKb,
  canEditKb,
  canAccessKb,
} from "./store";
import { seed as seedUsers, findUserByEmail, setUserRole, getUserById } from "@/lib/auth/store";
import { setWorkspaceMemberRole } from "@/lib/workspace/store";

const OWNER_ID = "usr_owner";
/** Default tenant used by the seed data (`ws_default`). */
const WS = "ws_default";
/** A different tenant - any KB it owns must be unreachable from WS. */
const WS_OTHER = "ws_other";
const inWs = (kbWorkspaceId = WS) => ({ callerWorkspaceId: WS, kbWorkspaceId });

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_TEAM_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_USER_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_MEMBER_STORE__;
  seedUsers();
});

describe("team + members", () => {
  it("seeds a team with 8 members and audit trail", () => {
    expect(getTeam().name).toBe("KnowledgeAI 团队");
    expect(listMembers().length).toBe(8);
    expect(listAudit().length).toBeGreaterThan(0);
  });

  it("updateTeam patches name/logo/plan", () => {
    updateTeam({ name: "新团队", plan: "企业版" });
    expect(getTeam().name).toBe("新团队");
    expect(getTeam().plan).toBe("企业版");
  });

  it("inviteMember adds with role and audit entry", () => {
    const before = listMembers().length;
    const m = inviteMember({ name: "新人", email: "new@team.dev", role: "viewer" });
    expect(listMembers().length).toBe(before + 1);
    expect(getMember(m.id)?.status).toBe("invited");
    expect(listAudit()[0].action).toBe("邀请成员");
  });

  it("updateMemberRole changes roles and removeMember deletes", async () => {
    const m = listMembers().find((x) => x.email === "viewer@knowledgeai.dev")!;
    updateMemberRole(m.id, "editor");
    expect(getMember(m.id)?.role).toBe("editor");
    await expect(removeMember(m.id)).resolves.toBe(true);
    expect(getMember(m.id)).toBeUndefined();
    await expect(removeMember("missing")).resolves.toBe(false);
  });

  it("findMemberByEmail is case-insensitive", () => {
    expect(findMemberByEmail("VIEWER@knowledgeai.dev")?.email).toBe("viewer@knowledgeai.dev");
    expect(findMemberByEmail("nobody@knowledgeai.dev")).toBeUndefined();
  });

  it("findMemberByUserId joins roster rows to accounts; workspace scoping uses userIds", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    expect(findMemberByUserId(viewer.id)?.email).toBe("viewer@knowledgeai.dev");
    expect(listMembers().find((m) => m.userId === viewer.id)?.id).toBeTruthy();
    expect(listMembers("ws_default").map((m) => m.email)).toContain("viewer@knowledgeai.dev");
    expect(listMembers("ws_other")).toEqual([]);
  });

  it("updateMemberRole updates roster role without touching global User.role or WorkspaceMember", async () => {
    const m = listMembers().find((x) => x.email === "viewer@knowledgeai.dev")!;
    await updateMemberRole(m.id, "editor");
    expect(getMember(m.id)?.role).toBe("editor");
    expect(findUserByEmail("viewer@knowledgeai.dev")?.role).toBe("viewer");
    // Workspace role authority is WorkspaceMember, not the roster row.
    expect(listMembers(WS).find((x) => x.email === m.email)?.role).toBe("viewer");
  });

  it("listMembers(workspaceId) projects WorkspaceMember role; global User.role never leaks in", async () => {
    const user = findUserByEmail("viewer@knowledgeai.dev")!;
    await setWorkspaceMemberRole(WS, user.id, "editor");
    expect(listMembers(WS).find((x) => x.userId === user.id)?.role).toBe("editor");
    expect(listMembers(WS).find((x) => x.userId === user.id)?.userId).toBe(user.id);
    // Changing global User.role does not change workspace role projection.
    await setUserRole("viewer@knowledgeai.dev", "admin");
    expect(listMembers(WS).find((x) => x.userId === user.id)?.role).toBe("editor");
    // Workspace role change does not change global User.role.
    await setWorkspaceMemberRole(WS, user.id, "viewer");
    expect(findUserByEmail("viewer@knowledgeai.dev")?.role).toBe("admin");
    await setUserRole("viewer@knowledgeai.dev", "viewer");
    // Banned account projects suspended status in workspace member list.
    const { setUserStatus } = await import("@/lib/auth/store");
    if (setUserStatus) {
      await setUserStatus(user.id, "banned");
      expect(listMembers(WS).find((x) => x.userId === user.id)?.status).toBe("suspended");
      expect(getUserById(user.id)).toBeTruthy();
    }
    expect(listMembers("nonexistent_ws")).toEqual([]);
  });

  it("removeMember removes roster row without demoting global account or WorkspaceMember role", async () => {
    const m = listMembers().find((x) => x.email === "admin@knowledgeai.dev")!;
    expect(findUserByEmail("admin@knowledgeai.dev")?.role).toBe("admin");
    await expect(removeMember(m.id)).resolves.toBe(true);
    expect(findUserByEmail("admin@knowledgeai.dev")?.role).toBe("admin");
    expect(listMembers(WS).find((x) => x.userId === m.userId)?.role).toBe("admin");
  });
});

describe("KB access", () => {
  it("explicit seed kbAccess by deterministic KB id (kb_seed3 -> private)", () => {
    expect(getKbAccess("kb_seed3", "财务报告")).toBe("private");
    expect(getKbAccess("kb_seed4", "运维手册")).toBe("edit");
    expect(getKbAccess("kb_seed6", "HR 政策")).toBe("private");
    expect(getKbAccess("kb_new", "产品文档")).toBe("view");
    // No implicit runtime matching by KB name — an unknown id is "view"
    // even when its display name matches a seeded KB.
    expect(getKbAccess("kb_unknown", "财务报告")).toBe("view");
  });

  it("setKbAccess overrides defaults", () => {
    setKbAccess("kb-x", "edit");
    expect(getKbAccess("kb-x", "随便")).toBe("edit");
  });

  it("canViewKb: owner always, viewers denied on private KBs", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    expect(canViewKb("kb_seed3", "财务报告", OWNER_ID, OWNER_ID, inWs())).toBe(true);
    expect(canViewKb("kb_seed3", "财务报告", viewer.id, OWNER_ID, inWs())).toBe(false);
    expect(canViewKb("kb_seed4", "运维手册", viewer.id, OWNER_ID, inWs())).toBe(true);
  });

  it("canAccessKb takes the tenant boundary from the objects", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    const kb = { id: "kb_seed3", name: "财务报告", ownerId: OWNER_ID, workspaceId: "ws_default" };
    expect(canAccessKb({ id: viewer.id, workspaceId: "ws_default" }, kb)).toBe(false);
    expect(canAccessKb({ id: viewer.id, workspaceId: "ws_other" }, kb)).toBe(false);
    expect(canAccessKb({ id: OWNER_ID, workspaceId: "ws_default" }, kb)).toBe(true);
  });

  it("canEditKb: owner + edit access; viewer cannot edit", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    expect(canEditKb("kb_seed4", "运维手册", OWNER_ID, OWNER_ID, inWs())).toBe(true);
    expect(canEditKb("kb_seed4", "运维手册", viewer.id, OWNER_ID, inWs())).toBe(true);
    expect(canEditKb("kb_new", "产品文档", viewer.id, OWNER_ID, inWs())).toBe(false);
  });

  it("per-KB member roles override KB access", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    // grant viewer edit on a private KB -> can view AND edit
    setKbMemberRole("kb_seed3", viewer.id, "editor");
    expect(getKbMemberRole("kb_seed3", viewer.id)).toBe("editor");
    expect(canViewKb("kb_seed3", "财务报告", viewer.id, OWNER_ID, inWs())).toBe(true);
    expect(canEditKb("kb_seed3", "财务报告", viewer.id, OWNER_ID, inWs())).toBe(true);
    expect(listKbMemberRoles("kb_seed3")).toHaveProperty(viewer.id);
    // revoke -> private again
    setKbMemberRole("kb_seed3", viewer.id, null);
    expect(canViewKb("kb_seed3", "财务报告", viewer.id, OWNER_ID, inWs())).toBe(false);
  });
});

// Regression: the tenant boundary must hold even for the KB owner.
// The old signature made the workspace ids optional and only enforced the
// check when BOTH were supplied - any call site that forgot one (the
// single-document GET did) silently disabled isolation.
describe("tenant boundary", () => {
  it("denies cross-workspace view even to the KB owner", () => {
    expect(canViewKb("kb_seed4", "运维手册", OWNER_ID, OWNER_ID, {
      callerWorkspaceId: WS_OTHER,
      kbWorkspaceId: WS,
    })).toBe(false);
  });

  it("denies cross-workspace edit even to the KB owner", () => {
    expect(canEditKb("kb_seed4", "运维手册", OWNER_ID, OWNER_ID, {
      callerWorkspaceId: WS_OTHER,
      kbWorkspaceId: WS,
    })).toBe(false);
  });

  it("denies cross-workspace view even with an explicit per-KB editor role", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    setKbMemberRole("kb_seed3", viewer.id, "editor");
    expect(canViewKb("kb_seed3", "财务报告", viewer.id, OWNER_ID, {
      callerWorkspaceId: WS_OTHER,
      kbWorkspaceId: WS,
    })).toBe(false);
  });

  it("allows the same workspace through", () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    expect(canViewKb("kb_seed4", "运维手册", viewer.id, OWNER_ID, {
      callerWorkspaceId: "ws_default",
      kbWorkspaceId: "ws_default",
    })).toBe(true);
  });
});
