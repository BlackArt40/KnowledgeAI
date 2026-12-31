// ---------------------------------------------------------------------------
// Workspace: multi-tenant organization containers.
//
// A Workspace is the tenant boundary: KBs, conversations and agent tasks
// belong to a workspace, and users only see data of workspaces they are a
// member of. The default workspace `ws_default` ("KnowledgeAI 团队") holds
// all seed users, so existing behavior is unchanged until a user creates /
// switches to another workspace.
//
// Tenant membership and workspace role are owned by `WorkspaceMember`
// (src/lib/workspace/member-store.ts, persisted to the WorkspaceMember table).
// `Workspace.memberIds` is a derived in-memory mirror synchronized with every
// WorkspaceMember mutation/hydration for call sites that read it. The Team /
// TeamMember models are legacy roster/audit/KB-ACL shells - NOT tenant access
// or workspace role authority. Platform role lives on global `User.role`.
// ---------------------------------------------------------------------------

import { recordAudit } from "@/lib/security/audit";
import { DEFAULT_BRAND_COLOR } from "@kai/shared/theme/brand-colors";
import { createEmptyWorkspaceStore } from "@/lib/db/store-factories";
import { isDbEnabled } from "@/lib/db/prisma";
import { createDefaultWorkspace } from "@/lib/seed/workspace";

import { readRequestCookie } from "@/lib/http/cookies";
import { uid } from "@/lib/ids";
import { DEMO_USERS } from "@/lib/seed/users";
import type { Role } from "@/lib/roles";
import {
  deleteWorkspaceMemberLocal,
  getWorkspaceMemberRecord,
  getWorkspaceMemberRole,
  hasWorkspaceMemberStore,
  listWorkspaceMemberRecords,
  replaceWorkspaceMembersLocal,
  setWorkspaceMemberLocal,
  type WorkspaceMemberRecord,
} from "./member-store";
import {
  persistWorkspace,
  persistWorkspaceMember,
  persistWorkspaceMembers,
  deleteWorkspaceFromDb,
  deleteWorkspaceMemberFromDb,
} from "@/lib/db/persist";

export type WorkspacePlan = "free" | "pro" | "enterprise";

export interface Workspace {
  id: string;
  name: string;
  plan: WorkspacePlan;
  ownerId: string;
  /** Derived mirror of WorkspaceMember userIds (owner included). */
  memberIds: string[];
  createdAt: number;
  /** Workspace-level brand color (see src/lib/theme/brand-colors.ts). */
  brandColor: string;
}

export const DEFAULT_WORKSPACE_ID = "ws_default";

type Store = Map<string, Workspace>;
const g = globalThis as unknown as { __KAI_WORKSPACE_STORE__?: Store };

function isMember(ws: Workspace, userId: string): boolean {
  return ws.ownerId === userId || getWorkspaceMemberRecord(ws.id, userId) !== undefined;
}

function defaultMemberRole(ws: Workspace, userId: string): Role {
  if (userId === ws.ownerId) return "owner";
  if (ws.id === DEFAULT_WORKSPACE_ID) {
    return DEMO_USERS.find((u) => u.id === userId)?.role ?? "viewer";
  }
  return "viewer";
}

/** Rebuild WorkspaceMember records from Workspace.memberIds (bootstrap fallback). */
function rebuildMembersFromWorkspaces(workspaces: Iterable<Workspace>): void {
  const records: WorkspaceMemberRecord[] = [];
  const now = Date.now();
  for (const ws of workspaces) {
    for (const userId of new Set([ws.ownerId, ...ws.memberIds])) {
      records.push({
        workspaceId: ws.id,
        userId,
        role: defaultMemberRole(ws, userId),
        joinedAt: now,
      });
    }
  }
  replaceWorkspaceMembersLocal(records);
  for (const ws of workspaces) syncMemberIds(ws);
}

function syncMemberIds(ws: Workspace): void {
  ws.memberIds = [
    ...new Set([ws.ownerId, ...listWorkspaceMemberRecords(ws.id).map((r) => r.userId)]),
  ];
}

function store(): Store {
  if (!g.__KAI_WORKSPACE_STORE__) {
    g.__KAI_WORKSPACE_STORE__ = createEmptyWorkspaceStore();
    // Demo-only seed: DB mode must never fall back to the in-memory demo tenant
    // (WS seed previously masked missing DB workspace rows after restart).
    if (!isDbEnabled()) {
      const demo = createDefaultWorkspace();
      g.__KAI_WORKSPACE_STORE__.set(demo.id, demo);
    }
    rebuildMembersFromWorkspaces(g.__KAI_WORKSPACE_STORE__.values());
  }
  if (!hasWorkspaceMemberStore()) {
    rebuildMembersFromWorkspaces(g.__KAI_WORKSPACE_STORE__.values());
  }
  return g.__KAI_WORKSPACE_STORE__;
}

/** Workspace role for `userId` in `workspaceId` (owner is always "owner"). */
export function getWorkspaceRole(workspaceId: string, userId: string): Role | undefined {
  const ws = store().get(workspaceId);
  if (!ws) return undefined;
  return ws.ownerId === userId ? "owner" : getWorkspaceMemberRole(workspaceId, userId);
}

/** Remove a user's WorkspaceMember entries from memory (account deleted). */
export function purgeUserFromWorkspaceMembersLocal(userId: string): void {
  for (const ws of store().values()) {
    if (getWorkspaceMemberRecord(ws.id, userId)) {
      deleteWorkspaceMemberLocal(ws.id, userId);
      syncMemberIds(ws);
    }
  }
}

/** Workspaces the user (by account id) is a member of. */
export function listWorkspaces(userId: string): Workspace[] {
  return [...store().values()]
    .filter((w) => isMember(w, userId))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** 全部工作区（管理端统计用：收入按月/工作区计费，不能按成员重复计）。 */
export function listAllWorkspaces(): Workspace[] {
  return [...store().values()];
}

export function getWorkspace(id: string): Workspace | undefined {
  return store().get(id);
}

/**
 * 删除某用户名下的工作区（管理员删号 / 测试清理）。默认租户 `ws_default`
 * 永不删除；返回删除数量。每个工作区先删库、成功后再删内存；失败抛错
 * 由调用方中止账号删除（DB 行不会在重启后复活）。
 */
export async function deleteWorkspacesOwnedBy(userId: string): Promise<number> {
  const s = store();
  let removed = 0;
  for (const id of [...s.keys()]) {
    const ws = s.get(id);
    if (!ws || ws.ownerId !== userId || id === DEFAULT_WORKSPACE_ID) continue;
    const persisted = await deleteWorkspaceFromDb(id);
    if (persisted === false) throw new Error(`deleteWorkspacesOwnedBy: DB delete failed for ${id}`);
    for (const rec of listWorkspaceMemberRecords(id)) {
      deleteWorkspaceMemberLocal(id, rec.userId);
    }
    s.delete(id);
    removed += 1;
  }
  return removed;
}

/** 把某用户 id 从所有工作区成员列表移除（删号后不留幽灵成员）。
 *  先落库成功再改内存，失败抛错。 */
export async function removeMemberEverywhere(userId: string): Promise<number> {
  let touched = 0;
  for (const ws of store().values()) {
    if (ws.ownerId === userId || !isMember(ws, userId)) continue;
    const deleted = await deleteWorkspaceMemberFromDb(ws.id, userId);
    if (deleted === false) throw new Error(`removeMemberEverywhere: DB delete failed for ${ws.id}`);
    deleteWorkspaceMemberLocal(ws.id, userId);
    syncMemberIds(ws);
    touched += 1;
  }
  return touched;
}

/** The default workspace (fallback when no cookie / invalid cookie). */
export function getDefaultWorkspace(): Workspace {
  return store().get(DEFAULT_WORKSPACE_ID)!;
}

/** Resolve the effective workspace for a user.
 *
 *  Order (fix, 2026-09-30):
 *    1. an explicitly requested workspace the user is a member of;
 *    2. the DEFAULT workspace, but only when the user is actually a member of
 *       it - this is the long-standing "no cookie / stale cookie -> default"
 *       behaviour and must stay intact (see below);
 *    3. a workspace the user OWNS (their personal workspace);
 *    4. any workspace they are a member of;
 *    5. **no tenant at all** (returns null) - never the shared default.
 *
 *  Why step 2 sits above step 3: the problem is that a self-registered
 *  account is assigned no workspace at all, yet fell back to `ws_default` -
 *  where, because an unnamed KB defaults to "view", it could read every
 *  non-private KB of the default organization. Creating a personal workspace
 *  for new accounts fixes that, but it must not change resolution for anyone
 *  already inside the default workspace: a demo user who creates an extra
 *  workspace still resolves to `ws_default` when no cookie is present
 *  (otherwise every "default workspace" assertion in the acceptance suite
 *  starts looking at the wrong tenant).
 *
 *  Step 5 rejects (returns null): any account without a membership - a
 *  leftover row, or a user removed from every workspace - must not silently
 *  become a member of the shared tenant and read its non-private KBs. Returning
 *  null makes the caller reject (401) instead of granting a cross-tenant read.
 *  Registration and OAuth paths already create a personal workspace
 *  (`ensurePersonalWorkspace`), so this branch is only reachable by accounts
 *  that genuinely belong nowhere.
 */
export function resolveWorkspace(userId: string, requestedId?: string | null): Workspace | null {
  const s = store();
  if (requestedId) {
    const ws = s.get(requestedId);
    if (ws && isMember(ws, userId)) return ws;
  }

  const fallback = s.get(DEFAULT_WORKSPACE_ID);
  if (fallback && isMember(fallback, userId)) return fallback;

  const owned = [...s.values()]
    .filter((w) => w.ownerId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (owned) return owned;

  const memberOf = [...s.values()]
    .filter((w) => isMember(w, userId))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (memberOf) return memberOf;

  // No membership and nothing owned: fail closed instead of adopting the
  // shared tenant (see the doc comment above, step 5).
  return null;
}

/**
 * 请求生效套餐：先按 `kai-workspace` cookie 解析租户（与 guard 同口径），
 * 解析不到再走默认工作区。供 `/api/auth/*` 这类不走 getRequestUser 的路由使用，
 * 保证响应里的 `plan` 与服务端实际的租户套餐一致（升级只写 workspace.plan）。
 */
export function effectiveWorkspacePlan(
  req: Request,
  user: { id: string }
): WorkspacePlan {
  const cookieId = readRequestCookie(req, "kai-workspace");
  // No resolvable tenant (see resolveWorkspace step 5): report the lowest plan
  // rather than the shared default tenant's.
  return resolveWorkspace(user.id, cookieId)?.plan ?? "free";
}

/** Workspaces the user OWNS (their personal tenant). Used by registration to
 *  decide whether a personal workspace still has to be created. */
export function listOwnedWorkspaces(userId: string): Workspace[] {
  return [...store().values()].filter((w) => w.ownerId === userId);
}

/**
 * Give a freshly created account its own tenant.
 *
 * A freshly created account gets its own tenant. Otherwise `resolveWorkspace`
 * would fall back to `ws_default` - and because the default access for an
 * unnamed KB is "view", a brand-new user could read every non-private KB of
 * the default organization. Creating a personal workspace here makes the
 * account's default tenant its own.
 *
 * Idempotent: returns the existing personal workspace when one is already
 * owned by the user. Returns `null` only when the store is unavailable.
 */
export function ensurePersonalWorkspace(input: {
  ownerId: string;
  ownerEmail?: string;
  ownerName?: string;
  /** Optional explicit name; defaults to "<name> 的工作区". */
  name?: string;
}): Workspace | null {
  const existing = listOwnedWorkspaces(input.ownerId).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (existing) return existing;
  const email = (input.ownerEmail ?? "").trim().toLowerCase();
  const display = (input.ownerName || email.split("@")[0] || "用户").trim();
  return createWorkspace({
    name: input.name || `${display} 的工作区`,
    ownerId: input.ownerId,
    ownerName: display,
  });
}

/** Is the user (by account id) a member of this workspace? */
export function workspaceOf(id: string, userId: string): boolean {
  const ws = store().get(id);
  return !!ws && isMember(ws, userId);
}

/** Add (or upsert role of) a member by userId. Persists WorkspaceMember FIRST
 *  and throws on DB failure before mutating memory. Default role: viewer. */
export async function addWorkspaceMember(
  id: string,
  userId: string,
  role?: Role
): Promise<Workspace | undefined> {
  const ws = store().get(id);
  if (!ws) return undefined;
  const existing = getWorkspaceMemberRecord(id, userId);
  const nextRole: Role =
    userId === ws.ownerId ? "owner" : role ?? existing?.role ?? "viewer";
  const record: WorkspaceMemberRecord = {
    workspaceId: id,
    userId,
    role: nextRole,
    joinedAt: existing?.joinedAt ?? Date.now(),
  };
  // 成员关系决定能读到哪些 KB，必须落盘成功后才算加入。
  if (!(await persistWorkspaceMember(record))) {
    throw new Error(`addWorkspaceMember: DB persist failed for ${id}/${userId}`);
  }
  setWorkspaceMemberLocal(record);
  syncMemberIds(ws);
  return ws;
}

/** Change a member's workspace role (DB write first; throws on failure). */
export async function setWorkspaceMemberRole(
  id: string,
  userId: string,
  role: Role
): Promise<WorkspaceMemberRecord | undefined> {
  const ws = store().get(id);
  if (!ws) return undefined;
  const existing = getWorkspaceMemberRecord(id, userId);
  if (!existing && userId !== ws.ownerId) return undefined;
  const record: WorkspaceMemberRecord = {
    workspaceId: id,
    userId,
    role: userId === ws.ownerId ? "owner" : role,
    joinedAt: existing?.joinedAt ?? Date.now(),
  };
  if (!(await persistWorkspaceMember(record))) {
    throw new Error(`setWorkspaceMemberRole: DB persist failed for ${id}/${userId}`);
  }
  setWorkspaceMemberLocal(record);
  syncMemberIds(ws);
  return record;
}

/** Remove a member (by userId). DB row deleted FIRST; throws on failure so the
 *  removed membership cannot resurrect in memory or after a restart. */
export async function removeWorkspaceMember(
  id: string,
  userId: string
): Promise<Workspace | undefined> {
  const ws = store().get(id);
  if (!ws) return undefined;
  if (userId === ws.ownerId) return ws; // owner cannot be removed here
  if (!isMember(ws, userId)) return ws;
  if (!(await deleteWorkspaceMemberFromDb(id, userId))) {
    throw new Error(`removeWorkspaceMember: DB delete failed for ${id}/${userId}`);
  }
  deleteWorkspaceMemberLocal(id, userId);
  syncMemberIds(ws);
  return ws;
}

/** Create a workspace (owner = creator). Audited as `workspace.create`. */
export function createWorkspace(input: {
  name: string;
  ownerId: string;
  ownerName: string;
  /** Additional member userIds (owner is always included). */
  memberIds?: string[];
}): Workspace {
  const ws: Workspace = {
    id: uid("ws"),
    name: input.name.trim() || "新工作区",
    plan: "free",
    ownerId: input.ownerId,
    memberIds: [...new Set([input.ownerId, ...(input.memberIds ?? [])])],
    createdAt: Date.now(),
    brandColor: DEFAULT_BRAND_COLOR,
  };
  store().set(ws.id, ws);
  const records: WorkspaceMemberRecord[] = ws.memberIds.map((userId) => ({
    workspaceId: ws.id,
    userId,
    role: userId === ws.ownerId ? "owner" : "viewer",
    joinedAt: ws.createdAt,
  }));
  for (const r of records) setWorkspaceMemberLocal(r);
  syncMemberIds(ws);
  void persistWorkspace(ws);
  void persistWorkspaceMembers(records);
  recordAudit({
    actorId: input.ownerId,
    actor: input.ownerName,
    action: "workspace.create",
    target: ws.name,
    detail: `创建工作区（成员 ${ws.memberIds.length} 人）`,
  });
  return ws;
}

/** Set a workspace's plan (paid via checkout). */
export function setWorkspacePlan(id: string, plan: WorkspacePlan): Workspace | undefined {
  const ws = store().get(id);
  if (!ws) return undefined;
  ws.plan = plan;
  void persistWorkspace(ws);
  return ws;
}

/**
 * Patch workspace fields (brandColor). Persisted write-through; audit
 * is recorded by the API route (it knows the actor + old value).
 */
export function updateWorkspace(id: string, patch: { brandColor?: string }): Workspace | undefined {
  const ws = store().get(id);
  if (!ws) return undefined;
  if (patch.brandColor !== undefined) ws.brandColor = patch.brandColor;
  void persistWorkspace(ws);
  return ws;
}
