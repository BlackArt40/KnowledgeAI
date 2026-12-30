// C1: WorkspaceMember single-authority, workspace/platform role separation,
// DB-first persistence and cross-tenant isolation invariants.
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  persistWorkspace: vi.fn(async () => true),
  persistWorkspaceMember: vi.fn(async () => true),
  persistWorkspaceMembers: vi.fn(async () => true),
  deleteWorkspaceMemberFromDb: vi.fn(async () => true),
  deleteWorkspaceFromDb: vi.fn(async () => true),
  deleteUserFromDb: vi.fn(async () => true),
}));

vi.mock("@/lib/db/persist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/persist")>()),
  ...dbMocks,
}));

import {
  GET as membersGET,
  POST as membersPOST,
  PATCH as membersPATCH,
  DELETE as membersDELETE,
} from "@/app/api/workspaces/members/route";
import { GET as adminUsersGET } from "@/app/api/admin/users/route";
import { GET as meGET } from "@/app/api/auth/me/route";
import { POST as invitePOST } from "@/app/api/team/invite/route";
import { POST as acceptPOST } from "@/app/api/team/invite/accept/route";
import { createToken } from "@/lib/auth/session";
import { authorize, getRequestUser } from "@/lib/auth/guard";
import * as authStore from "@/lib/auth/store";
import {
  createUser,
  deleteUser,
  findUserByEmail,
  seed as seedUsers,
} from "@/lib/auth/store";
import {
  addWorkspaceMember,
  createWorkspace,
  deleteWorkspacesOwnedBy,
  getDefaultWorkspace,
  getWorkspace,
  getWorkspaceRole,
  listWorkspaces,
  removeMemberEverywhere,
  removeWorkspaceMember,
  setWorkspaceMemberRole,
  updateWorkspace,
  resolveWorkspace,
  workspaceOf,
} from "@/lib/workspace/store";
import {
  deleteWorkspaceMemberLocal,
  getWorkspaceMemberRecord,
  listWorkspaceMemberRecords,
} from "@/lib/workspace/member-store";
import { inviteMember } from "@/lib/team/store";
import type { Role } from "@/lib/roles";

const OWNER = { id: "usr_owner", email: "owner@knowledgeai.dev", name: "Owner", role: "owner" as Role };
const ADMIN = { id: "usr_admin", email: "admin@knowledgeai.dev", name: "Admin", role: "admin" as Role };
const EDITOR = { id: "usr_editor", email: "editor@knowledgeai.dev", name: "Editor", role: "editor" as Role };

const ALL_SLOTS = [
  "__KAI_WORKSPACE_STORE__",
  "__KAI_WORKSPACE_MEMBER_STORE__",
  "__KAI_USER_STORE__",
  "__KAI_TEAM_STORE__",
  "__KAI_INVITE_SEATS__",
];

async function cookieFor(user: { id: string; email: string; name: string; role: Role }, workspaceId?: string) {
  const token = await createToken(user, 60);
  return `kai-token=${token}${workspaceId ? `; kai-workspace=${workspaceId}` : ""}`;
}

function req(
  method: string,
  cookie?: string,
  body?: unknown,
  query = "",
  extraCookies = ""
): Request {
  return new Request(`http://localhost/api/workspaces/members${query}`, {
    method,
    headers: {
      ...(cookie ? { cookie: `${cookie}${extraCookies ? `; ${extraCookies}` : ""}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  for (const key of ALL_SLOTS) delete (globalThis as Record<string, unknown>)[key];
  vi.clearAllMocks();
  dbMocks.persistWorkspace.mockResolvedValue(true);
  dbMocks.persistWorkspaceMember.mockResolvedValue(true);
  dbMocks.persistWorkspaceMembers.mockResolvedValue(true);
  dbMocks.deleteWorkspaceMemberFromDb.mockResolvedValue(true);
  dbMocks.deleteWorkspaceFromDb.mockResolvedValue(true);
  dbMocks.deleteUserFromDb.mockResolvedValue(true);
  seedUsers();
});

describe("WorkspaceMember role authority vs platform role", () => {
  it("resolves workspace-specific role from kai-workspace cookie and never mutates global User.role", async () => {
    // usr_admin is platform admin (global role admin). Make them workspace admin in A, viewer in B.
    const wsA = createWorkspace({ name: "Tenant A", ownerId: OWNER.id, ownerName: OWNER.name });
    const wsB = createWorkspace({ name: "Tenant B", ownerId: OWNER.id, ownerName: OWNER.name });
    await addMember(wsA.id, ADMIN.id, "admin");
    await addMember(wsB.id, ADMIN.id, "viewer");

    const reqA = req("GET", await cookieFor(ADMIN), undefined, "", `kai-workspace=${wsA.id}`);
    const reqB = req("GET", await cookieFor(ADMIN), undefined, "", `kai-workspace=${wsB.id}`);
    const uA = await getRequestUser(reqA);
    const uB = await getRequestUser(reqB);
    expect(uA?.workspaceId).toBe(wsA.id);
    expect(uA?.role).toBe("admin");
    expect(uB?.workspaceId).toBe(wsB.id);
    expect(uB?.role).toBe("viewer");
    // platformRole is global User.role in both workspaces.
    expect(uA?.platformRole).toBe("admin");
    expect(uB?.platformRole).toBe("admin");

    // /api/auth/me returns effective workspace role + platformRole.
    const meA = await meGET(req("GET", await cookieFor(ADMIN), undefined, "", `kai-workspace=${wsA.id}`));
    expect(meA.status).toBe(200);
    const meBody = (await meA.json()) as Record<string, unknown>;
    // sanitize(user) spreads role; response nests user or top-level?
    const payload = (meBody.user ?? meBody) as Record<string, unknown>;
    expect(payload.role).toBe("admin");
    expect(payload.platformRole).toBe("admin");

    // Role edits/removals on workspace rows never rewrite global User.role.
    const ownerCookie = await cookieFor(OWNER, wsA.id);
    const patched = await membersPATCH(req("PATCH", ownerCookie, { email: ADMIN.email, role: "editor" }, `?workspaceId=${wsA.id}`));
    expect(patched!.status).toBe(200);
    expect(getWorkspaceRole(wsA.id, ADMIN.id)).toBe("editor");
    expect(getWorkspaceRole(wsB.id, ADMIN.id)).toBe("viewer");
    expect(findUserByEmail(ADMIN.email)?.role).toBe("admin");

    const removed = await membersDELETE(req("DELETE", ownerCookie, undefined, `?workspaceId=${wsA.id}&email=${ADMIN.email}`));
    expect(removed!.status).toBe(200);
    expect(getWorkspaceMemberRecord(wsA.id, ADMIN.id)).toBeUndefined();
    expect(getWorkspace(wsA.id)!.memberIds).not.toContain(ADMIN.id);
    expect(getWorkspaceRole(wsB.id, ADMIN.id)).toBe("viewer");
    expect(findUserByEmail(ADMIN.email)?.role).toBe("admin");
  });

  it("authorize({ platform: true }) checks platformRole while workspace gate checks role; /api/admin/* and /api/auth/me agree", async () => {
    // Workspace owner (in own workspace) whose global platform role is editor.
    const editorOwner = await createUser("WsOwner", "ws-owner@example.com", "password123", "editor");
    if ("error" in editorOwner) throw new Error(editorOwner.error);
    const ws = createWorkspace({ name: "Owned by editor", ownerId: editorOwner.id, ownerName: editorOwner.name });
    const cookie = await cookieFor({ id: editorOwner.id, email: editorOwner.email, name: editorOwner.name, role: "editor" }, ws.id);

    const u = await getRequestUser(new Request("http://localhost/api/admin/users", { headers: { cookie } }));
    expect(u?.role).toBe("owner");
    expect(u?.platformRole).toBe("editor");

    const platformDenied = await authorize(
      new Request("http://localhost/api/admin/users", { headers: { cookie } }),
      { platform: true, minRole: "admin" }
    );
    expect(platformDenied.user).toBeNull();
    expect(platformDenied.error?.status).toBe(403);

    const wsAllowed = await authorize(
      new Request("http://localhost/api/admin/users", { headers: { cookie } }),
      { minRole: "editor" }
    );
    expect(wsAllowed.error).toBeNull();
    expect(wsAllowed.user?.role).toBe("owner");

    // Real admin endpoint: workspace owner with platformRole editor gets 403.
    const adminRes = await adminUsersGET(new Request("http://localhost/api/admin/users", { headers: { cookie } }));
    expect(adminRes.status).toBe(403);

    // Global platform admin (global role admin) who is only viewer in a workspace passes /api/admin.
    const adminWs = createWorkspace({ name: "Admin viewer ws", ownerId: OWNER.id, ownerName: OWNER.name });
    await addMember(adminWs.id, ADMIN.id, "viewer");
    const adminCookie = await cookieFor(ADMIN, adminWs.id);
    const adminOk = await adminUsersGET(new Request("http://localhost/api/admin/users", { headers: { cookie: adminCookie } }));
    expect(adminOk.status).toBe(200);
  });

  it("invite accept grants WorkspaceMember role from invite intent, never setUserRole or token role", async () => {
    const setUserRoleSpy = vi.spyOn(authStore, "setUserRole");
    const ownerCookie = await cookieFor(OWNER);
    const target = await createUser("Invitee", "c1-invitee@example.com", "password123", "viewer");
    if ("error" in target) throw new Error(target.error);

    const invited = await invitePOST(
      new Request("http://localhost/api/team/invite", {
        method: "POST",
        headers: { cookie: ownerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ email: target.email, role: "editor" }),
      })
    );
    expect(invited.status).toBe(201);
    const invBody = (await invited.json()) as { inviteUrl?: string };
    const token = new URL(invBody.inviteUrl!).searchParams.get("token")!;

    const acceptRes = await acceptPOST(
      new Request("http://localhost/api/team/invite/accept", {
        method: "POST",
        headers: { cookie: await cookieFor({ ...target, role: "viewer" }), "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      })
    );
    expect(acceptRes.status).toBe(200);
    expect(getWorkspaceRole("ws_default", target.id)).toBe("editor");
    expect(findUserByEmail(target.email)?.role).toBe("viewer");
    expect(setUserRoleSpy).not.toHaveBeenCalled();
    setUserRoleSpy.mockRestore();
  });
});

async function addMember(workspaceId: string, userId: string, role: Role) {
  await addWorkspaceMember(workspaceId, userId, role);
}

describe("/api/workspaces/members PATCH/POST/DELETE authorization & DB-first semantics", () => {
  it("PATCH updates WorkspaceMember + persists, never touches global User.role, with full guard matrix", async () => {
    const setUserRoleSpy = vi.spyOn(authStore, "setUserRole");
    const ws = createWorkspace({ name: "WS", ownerId: OWNER.id, ownerName: OWNER.name });
    await addMember(ws.id, ADMIN.id, "admin");
    await addMember(ws.id, EDITOR.id, "editor");
    const ownerCookie = await cookieFor(OWNER);
    const adminCookie = await cookieFor(ADMIN);
    const editorCookie = await cookieFor(EDITOR);

    // Unauthenticated → 401
    expect((await membersPATCH(req("PATCH", undefined, { email: EDITOR.email, role: "viewer" }, `?workspaceId=${ws.id}`)))!.status).toBe(401);
    // Cross-tenant non-member of ws → 403 before body validation (400 avoided)
    const outsider = await createUser("Out", "c1-out@example.com", "password123", "viewer");
    if ("error" in outsider) throw new Error(outsider.error);
    const outsiderWs = createWorkspace({ name: "Out ws", ownerId: outsider.id, ownerName: outsider.name });
    const outsiderCookie = await cookieFor(outsider, outsiderWs.id);
    expect((await membersPATCH(req("PATCH", outsiderCookie, { workspaceId: ws.id, email: "bad", role: "viewer" })))!.status).toBe(403);
    // Non-owner member (viewer in ws) cannot manage → 403 (canManage gate before body validation)
    await addMember(ws.id, outsider.id, "viewer");
    expect((await membersPATCH(req("PATCH", outsiderCookie, { workspaceId: ws.id, email: "bad", role: "viewer" })))!.status).toBe(403);
    // Invalid body / role → 400
    expect((await membersPATCH(req("PATCH", ownerCookie, { workspaceId: ws.id, email: "not-an-email", role: "viewer" })))!.status).toBe(400);
    // Target workspace missing → 404
    expect((await membersPATCH(req("PATCH", ownerCookie, { workspaceId: "ws_missing", email: EDITOR.email, role: "viewer" })) )!.status).toBe(404);
    // Target member missing → 404
    expect((await membersPATCH(req("PATCH", ownerCookie, { workspaceId: ws.id, email: "nobody-here@example.com", role: "viewer" })))!.status).toBe(404);
    // role=owner → 403
    expect((await membersPATCH(req("PATCH", ownerCookie, { workspaceId: ws.id, email: EDITOR.email, role: "owner" })))!.status).toBe(403);
    // target owner → 403
    expect((await membersPATCH(req("PATCH", adminCookie, { workspaceId: ws.id, email: OWNER.email, role: "viewer" })))!.status).toBe(403);
    // self edit → 403
    expect((await membersPATCH(req("PATCH", ownerCookie, { workspaceId: ws.id, email: OWNER.email, role: "admin" })))!.status).toBe(403);
    // admin cannot edit another admin (outranks target false)
    await addMember(ws.id, outsider.id, "admin");
    expect((await membersPATCH(req("PATCH", adminCookie, { workspaceId: ws.id, email: outsider.email, role: "viewer" })))!.status).toBe(403);
    // admin cannot grant admin (outranks role false)
    expect((await membersPATCH(req("PATCH", adminCookie, { workspaceId: ws.id, email: EDITOR.email, role: "admin" })))!.status).toBe(403);
    // editor cannot edit anyone (member.manage permission false)
    expect((await membersPATCH(req("PATCH", editorCookie, { workspaceId: ws.id, email: OWNER.email, role: "viewer" })))!.status).toBe(403);

    // Admin can edit editor (outranks both ways) → allowed.
    const adminOk = await membersPATCH(req("PATCH", adminCookie, { workspaceId: ws.id, email: EDITOR.email, role: "viewer" }));
    expect(adminOk!.status).toBe(200);

    // Happy path: owner promotes editor to admin; WorkspaceMember + persist called; global role unchanged.
    const ok = await membersPATCH(req("PATCH", ownerCookie, { workspaceId: ws.id, email: EDITOR.email, role: "admin" }));
    expect(ok!.status).toBe(200);
    expect(getWorkspaceMemberRecord(ws.id, EDITOR.id)?.role).toBe("admin");
    expect(dbMocks.persistWorkspaceMember).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: ws.id, userId: EDITOR.id, role: "admin" }));
    expect(findUserByEmail(EDITOR.email)?.role).toBe("editor");
    expect(setUserRoleSpy).not.toHaveBeenCalled();
  });

  it("PATCH supports pending invited role change without setting global User.role", async () => {
    const ownerCookie = await cookieFor(OWNER);
    const inv = inviteMember({ name: "", email: "pending-patch@example.com", role: "viewer" });
    const res = await membersPATCH(req("PATCH", ownerCookie, { workspaceId: "ws_default", email: inv.email, role: "editor" }));
    expect(res!.status).toBe(200);
    expect(getWorkspaceMemberRecord("ws_default", "nonexistent")).toBeUndefined();
    expect(inv.role).toBe("editor");
    // Target owner role missing edge: unknown email → 404
    expect((await membersPATCH(req("PATCH", ownerCookie, { workspaceId: "ws_default", email: "ghost@example.com", role: "editor" })))!.status).toBe(404);
  });

  it("PATCH returns 500 and keeps memory role when DB persist fails", async () => {
    const ws = createWorkspace({ name: "WS", ownerId: OWNER.id, ownerName: OWNER.name });
    await addMember(ws.id, EDITOR.id, "editor");
    dbMocks.persistWorkspaceMember.mockResolvedValueOnce(false);
    const res = await membersPATCH(req("PATCH", await cookieFor(OWNER), { email: EDITOR.email, role: "admin" }, `?workspaceId=${ws.id}`));
    expect(res!.status).toBe(500);
    expect(getWorkspaceMemberRecord(ws.id, EDITOR.id)?.role).toBe("editor");
  });

  it("POST persists WorkspaceMember with default viewer or explicit role; DB failure → 500", async () => {
    const ws = createWorkspace({ name: "WS", ownerId: OWNER.id, ownerName: OWNER.name });
    const cookie = await cookieFor(OWNER);
    // POST role=owner forbidden
    expect((await membersPOST(req("POST", cookie, { email: EDITOR.email, role: "owner" }, `?workspaceId=${ws.id}`)))!.status).toBe(403);
    // Default role viewer
    const def = await membersPOST(req("POST", cookie, { email: EDITOR.email }, `?workspaceId=${ws.id}`));
    expect(def!.status).toBe(201);
    expect(getWorkspaceRole(ws.id, EDITOR.id)).toBe("viewer");
    // DB failure on add → 500 and memory unchanged
    dbMocks.persistWorkspaceMember.mockResolvedValueOnce(false);
    const fail = await membersPOST(req("POST", cookie, { email: ADMIN.email }, `?workspaceId=${ws.id}`));
    expect(fail!.status).toBe(500);
    expect(getWorkspaceMemberRecord(ws.id, ADMIN.id)).toBeUndefined();
  });

  it("DELETE enforces outranks / owner / self guards and DB-first delete on failure", async () => {
    const ws = createWorkspace({ name: "WS", ownerId: OWNER.id, ownerName: OWNER.name });
    await addMember(ws.id, ADMIN.id, "admin");
    await addMember(ws.id, EDITOR.id, "editor");
    const ownerCookie = await cookieFor(OWNER);
    const adminCookie = await cookieFor(ADMIN);

    // Admin can remove editor (strictly below admin)
    const ok = await membersDELETE(req("DELETE", adminCookie, undefined, `?workspaceId=${ws.id}&email=${EDITOR.email}`));
    expect(ok!.status).toBe(200);
    expect(getWorkspaceMemberRecord(ws.id, EDITOR.id)).toBeUndefined();
    expect(dbMocks.deleteWorkspaceMemberFromDb).toHaveBeenCalledWith(ws.id, EDITOR.id);

    // Admin cannot remove another admin (not strictly outranked)
    const admin2 = await createUser("Admin2", "c1-admin2@example.com", "password123", "viewer");
    if ("error" in admin2) throw new Error(admin2.error);
    await addMember(ws.id, admin2.id, "admin");
    expect((await membersDELETE(req("DELETE", adminCookie, undefined, `?workspaceId=${ws.id}&email=${admin2.email}`)))!.status).toBe(403);

    // Editor cannot remove anyone (no member.manage)
    await addMember(ws.id, EDITOR.id, "editor");
    expect((await membersDELETE(req("DELETE", await cookieFor(EDITOR), undefined, `?workspaceId=${ws.id}&email=${ADMIN.email}`)))!.status).toBe(403);

    // Self removal / removing owner → 400
    expect((await membersDELETE(req("DELETE", ownerCookie, undefined, `?workspaceId=${ws.id}&email=${OWNER.email}`)))!.status).toBe(400);

    // DB failure → 500 and memory row kept
    dbMocks.deleteWorkspaceMemberFromDb.mockResolvedValueOnce(false);
    const fail = await membersDELETE(req("DELETE", ownerCookie, undefined, `?workspaceId=${ws.id}&email=${ADMIN.email}`));
    expect(fail!.status).toBe(500);
    expect(getWorkspaceMemberRecord(ws.id, ADMIN.id)).toBeDefined();

    // store-level removeWorkspaceMember on non-existent member is a no-op (no DB call)
    dbMocks.deleteWorkspaceMemberFromDb.mockClear();
    await removeWorkspaceMember(ws.id, "usr_missing");
    expect(dbMocks.deleteWorkspaceMemberFromDb).not.toHaveBeenCalled();
  });
});

describe("Cross-tenant isolation & bulk cleanup (DB-first)", () => {
  it("membership in workspace A grants zero membership or role in workspace B", async () => {
    const wsA = createWorkspace({ name: "A", ownerId: OWNER.id, ownerName: OWNER.name });
    const wsB = createWorkspace({ name: "B", ownerId: ADMIN.id, ownerName: ADMIN.name });
    await addMember(wsA.id, EDITOR.id, "editor");

    expect(getWorkspaceRole(wsB.id, EDITOR.id)).toBeUndefined();
    expect(workspaceOf(wsB.id, EDITOR.id)).toBe(false);
    expect(listWorkspaces(EDITOR.id).map((w) => w.id)).not.toContain(wsB.id);

    const cookieA = await cookieFor(EDITOR, wsA.id);
    expect(resolveWorkspace(EDITOR.id, wsB.id)?.id).not.toBe(wsB.id);
    expect((await membersGET(req("GET", cookieA, undefined, `?workspaceId=${wsB.id}`)))!.status).toBe(403);
    expect((await membersPATCH(req("PATCH", cookieA, { workspaceId: wsB.id, email: OWNER.email, role: "viewer" })))!.status).toBe(403);
    expect((await membersDELETE(req("DELETE", cookieA, undefined, `?workspaceId=${wsB.id}&email=${ADMIN.email}`)))!.status).toBe(403);
  });

  it("createWorkspace grants owner + viewer WorkspaceMember rows and syncs memberIds mirror", () => {
    const ws = createWorkspace({ name: "Init", ownerId: OWNER.id, ownerName: OWNER.name, memberIds: [EDITOR.id] });
    expect(getWorkspaceRole(ws.id, OWNER.id)).toBe("owner");
    expect(getWorkspaceRole(ws.id, EDITOR.id)).toBe("viewer");
    expect([...ws.memberIds].sort()).toEqual([EDITOR.id, OWNER.id].sort());
    expect(dbMocks.persistWorkspaceMembers).toHaveBeenCalled();
  });

  it("removeMemberEverywhere removes from all non-owned workspaces (DB-first); DB failure keeps memory", async () => {
    const wsA = createWorkspace({ name: "A", ownerId: OWNER.id, ownerName: OWNER.name });
    const wsB = createWorkspace({ name: "B", ownerId: OWNER.id, ownerName: OWNER.name });
    await addMember(wsA.id, EDITOR.id, "admin");
    await addMember(wsB.id, EDITOR.id, "viewer");

    dbMocks.deleteWorkspaceMemberFromDb.mockResolvedValueOnce(false);
    await expect(removeMemberEverywhere(EDITOR.id)).rejects.toThrow();
    expect(getWorkspaceMemberRecord(wsA.id, EDITOR.id)).toBeDefined();

    const n = await removeMemberEverywhere(EDITOR.id);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(getWorkspaceMemberRecord(wsA.id, EDITOR.id)).toBeUndefined();
    expect(getWorkspaceMemberRecord(wsB.id, EDITOR.id)).toBeUndefined();
    expect(getWorkspace(wsA.id)!.memberIds).not.toContain(EDITOR.id);
  });

  it("deleteWorkspacesOwnedBy deletes DB first, cleans WorkspaceMember memory; DB failure throws and keeps both", async () => {
    const ws = createWorkspace({ name: "Disposable", ownerId: EDITOR.id, ownerName: EDITOR.name, memberIds: [ADMIN.id] });
    dbMocks.deleteWorkspaceFromDb.mockResolvedValueOnce(false);
    await expect(deleteWorkspacesOwnedBy(EDITOR.id)).rejects.toThrow();
    expect(getWorkspace(ws.id)).toBeDefined();
    expect(getWorkspaceMemberRecord(ws.id, ADMIN.id)).toBeDefined();

    expect(await deleteWorkspacesOwnedBy(EDITOR.id)).toBe(1);
    expect(getWorkspace(ws.id)).toBeUndefined();
    expect(listWorkspaceMemberRecords(ws.id)).toEqual([]);
  });

  it("deleteUser purges local WorkspaceMember entries and never leaves ghost memberIds", async () => {
    const u = await createUser("Temp", "c1-temp@example.com", "password123", "viewer");
    if ("error" in u) throw new Error(u.error);
    const ws = createWorkspace({ name: "Shared", ownerId: OWNER.id, ownerName: OWNER.name });
    await addWorkspaceMember(ws.id, u.id, "editor");
    expect(getWorkspaceMemberRecord(ws.id, u.id)).toBeDefined();

    await deleteUser(u.id);
    expect(getWorkspaceMemberRecord(ws.id, u.id)).toBeUndefined();
    expect(getWorkspace(ws.id)!.memberIds).not.toContain(u.id);
    // Default workspace row for owner survives.
    expect(getDefaultWorkspace().ownerId).toBe(OWNER.id);
  });
});

describe("WorkspaceMember store edge branches", () => {
  it("lazy member store init, no-op local deletes, rebuild fallback, and role update edge cases", async () => {
    // Direct member-store read creates lazy slot without touching workspace store.
    delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_MEMBER_STORE__;
    expect(listWorkspaceMemberRecords("ws_none")).toEqual([]);
    deleteWorkspaceMemberLocal("ws_none", "u_none");

    // Bare legacy workspace map with no member slot triggers rebuildMembersFromWorkspaces.
    delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_MEMBER_STORE__;
    const wsSlot = new Map([
      ["ws_default", {
        id: "ws_default", name: "Default", plan: "pro", ownerId: OWNER.id,
        memberIds: [OWNER.id, EDITOR.id, "usr_unknown"], createdAt: 1, brandColor: "#000",
      }],
      ["ws_other_x", {
        id: "ws_other_x", name: "Other", plan: "free", ownerId: EDITOR.id,
        memberIds: ["usr_non_demo"], createdAt: 2, brandColor: "#000",
      }],
    ]);
    (globalThis as Record<string, unknown>).__KAI_WORKSPACE_STORE__ = wsSlot;
    expect(getWorkspaceRole("ws_default", OWNER.id)).toBe("owner");
    expect(getWorkspaceRole("ws_default", EDITOR.id)).toBe("editor");
    expect(getWorkspaceRole("ws_default", "usr_unknown")).toBe("viewer");
    expect(getWorkspaceRole("ws_other_x", "usr_non_demo")).toBe("viewer");

    // setWorkspaceMemberRole edges
    expect(await setWorkspaceMemberRole("ws_missing", EDITOR.id, "viewer")).toBeUndefined();
    expect(await setWorkspaceMemberRole("ws_default", "usr_not_a_member", "viewer")).toBeUndefined();
    // Owner row present or missing — role forced to owner and joinedAt default applied when missing.
    deleteWorkspaceMemberLocal("ws_default", OWNER.id);
    const ownerRec = await setWorkspaceMemberRole("ws_default", OWNER.id, "viewer");
    expect(ownerRec?.role).toBe("owner");
    expect(await setWorkspaceMemberRole("ws_default", EDITOR.id, "admin")).toMatchObject({ role: "admin" });

    // removeWorkspaceMember edges: missing ws, owner, non-member
    expect(await removeWorkspaceMember("ws_missing", EDITOR.id)).toBeUndefined();
    const ownerWs = await removeWorkspaceMember("ws_default", OWNER.id);
    expect(ownerWs?.ownerId).toBe(OWNER.id);
    expect(await removeWorkspaceMember("ws_default", "usr_not_a_member")).toBeDefined();

    // createWorkspace blank name + updateWorkspace branches
    const blank = createWorkspace({ name: "   ", ownerId: OWNER.id, ownerName: OWNER.name });
    expect(blank.name).toBe("新工作区");
    expect(updateWorkspace("ws_missing", { brandColor: "#fff" })).toBeUndefined();
    expect(updateWorkspace(blank.id, {})).toBeDefined();
    expect(updateWorkspace(blank.id, { brandColor: "#123456" })?.brandColor).toBe("#123456");
  });
});
