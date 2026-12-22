import type { Team, Member, AuditEntry, Role, KbAccess, KbMemberRole } from "./types";
import { persistTeam, persistAuditEntry, persistTeamMember, deleteTeamMemberFromDb } from "@/lib/db/persist";
import { findUserByEmail, getUserById, setUserRole } from "@/lib/auth/store";
import { getWorkspace } from "@/lib/workspace/store";
import { decideKbAccess, type KbAccessFacts } from "@/lib/auth/policy";
import { uid } from "@/lib/ids";
import { createEmptyTeamStore } from "@/lib/db/store-factories";
import { SEED_MEMBERS, SEED_AUDIT } from "@/lib/seed/team";
import { SEED_KB_ACCESS } from "@/lib/seed/kb-data";
import { isDbEnabled } from "@/lib/db/prisma";
import { upgradeLegacyStores } from "@/lib/legacy/upgrade-legacy-stores";

type Store = {
  team: Team;
  members: Map<string, Member>;
  audit: AuditEntry[];
  kbAccess: Map<string, KbAccess>;
  /** Per-KB member role overrides (kbId -> userId -> role). */
  kbMemberRoles: Map<string, Record<string, KbMemberRole>>;
  seeded: boolean;
};

const g = globalThis as unknown as { __KAI_TEAM_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_TEAM_STORE__) g.__KAI_TEAM_STORE__ = createEmptyTeamStore();
  upgradeLegacyStores();
  return g.__KAI_TEAM_STORE__;
}

/** Seed data lives in src/lib/seed/; applied only in demo mode. */
function seed() {
  const s = store();
  if (s.seeded || isDbEnabled()) return;
  s.seeded = true;
  const now = Date.now();
  const min = 60 * 1000;

  // Explicit per-KB access records keyed by deterministic seed KB ids (no
  // implicit Chinese KB-name matching at runtime).
  for (const [kbId, access] of Object.entries(SEED_KB_ACCESS) as [string, KbAccess][]) {
    s.kbAccess.set(kbId, access);
  }
  for (const m of SEED_MEMBERS) {
    const member: Member = {
      id: uid("m"),
      userId: findUserByEmail(m.email)?.id,
      name: m.name,
      email: m.email,
      role: m.role,
      status: m.status,
      lastActiveAt: now - m.lastActiveMinAgo * min,
      joinedAt: now - m.joinedDaysAgo * 24 * 60 * min,
    };
    s.members.set(member.id, member);
  }
  for (const a of SEED_AUDIT) {
    const entry: AuditEntry = {
      id: uid("m"),
      actor: a.actor,
      action: a.action,
      target: a.target,
      detail: a.detail,
      createdAt: now - a.ageMin * min,
    };
    s.audit.push(entry);
  }
}

export function getTeam(): Team {
  seed();
  return store().team;
}

export function updateTeam(patch: Partial<Pick<Team, "name" | "logoInitial" | "plan">>): Team {
  seed();
  const s = store();
  s.team = { ...s.team, ...patch };
  void persistTeam({ ...s.team, kbAccess: Object.fromEntries(s.kbAccess), kbMemberRoles: Object.fromEntries(s.kbMemberRoles) });
  return s.team;
}

/**
 * Project a stored member onto the live account where linked. Authorization and
 * account status live on the auth `User` (single authority); the team row stays
 * as roster/profile + audit. Pending invitations keep their stored role/status.
 */
function projectMember(m: Member): Member {
  if (!m.userId) return m;
  const user = getUserById(m.userId);
  if (!user) return m;
  const role = m.status === "invited" ? m.role : user.role;
  const status =
    m.status === "invited"
      ? "invited"
      : user.status === "banned"
        ? "suspended"
        : m.status === "suspended"
          ? "suspended"
          : "active";
  return { ...m, role, status };
}

/**
 * Team members, newest first.
 *
 * `workspaceId` scopes the roster to that tenant's `memberIds` (Workspace owns
 * tenant membership; TeamMember links by `userId`). Omit the argument only for
 * platform-level callers (notifications / seat accounting).
 */
export function listMembers(workspaceId?: string): Member[] {
  seed();
  const all = Array.from(store().members.values())
    .sort((a, b) => b.joinedAt - a.joinedAt)
    .map(projectMember);
  if (!workspaceId) return all;
  const ws = getWorkspace(workspaceId);
  if (!ws) return [];
  const ids = new Set(ws.memberIds);
  return all.filter((m) => !!m.userId && ids.has(m.userId));
}

export function getMember(id: string): Member | undefined {
  seed();
  const m = store().members.get(id);
  return m ? projectMember(m) : undefined;
}

/** Internal raw lookup (mutations must operate on the stored object, never on
 *  the projected copy returned to readers). */
function rawMemberByEmail(email: string): Member | undefined {
  seed();
  const needle = email.trim().toLowerCase();
  return Array.from(store().members.values()).find((x) => x.email.toLowerCase() === needle);
}

/** Duplicate-invite guard / email-keyed lookups (case-insensitive). */
export function findMemberByEmail(email: string): Member | undefined {
  const m = rawMemberByEmail(email);
  return m ? projectMember(m) : undefined;
}

/** Look up a roster member by linked account id (canonical join key). */
export function findMemberByUserId(userId: string): Member | undefined {
  seed();
  const direct = Array.from(store().members.values()).find((m) => m.userId === userId);
  if (direct) return projectMember(direct);
  const user = getUserById(userId);
  if (!user) return undefined;
  return findMemberByEmail(user.email);
}

export function inviteMember(input: { name: string; email: string; role: Role }, actor = "系统"): Member {
  seed();
  const s = store();
  const member: Member = {
    id: uid("m"),
    userId: findUserByEmail(input.email)?.id,
    name: input.name || input.email.split("@")[0],
    email: input.email,
    role: input.role,
    status: "invited",
    lastActiveAt: Date.now(),
    joinedAt: Date.now(),
  };
  s.members.set(member.id, member);
  const entry: AuditEntry = {
    id: uid("m"),
    actor,
    action: "邀请成员",
    target: member.name,
    detail: `以 ${member.role} 角色邀请加入团队`,
    createdAt: Date.now(),
  };
  s.audit.unshift(entry);
  void persistTeamMember(member);
  void persistAuditEntry(entry);
  return member;
}

/** Accept an invitation: the invited email's member row becomes active and the
 *  account role follows (authorization reads the live user, not the display row). */
export async function activateMemberByEmail(
  email: string,
  role: Role,
  actor = "系统"
): Promise<Member | undefined> {
  seed();
  const s = store();
  const target = rawMemberByEmail(email);
  if (!target) return undefined;
  target.userId = findUserByEmail(target.email)?.id;
  target.status = "active";
  target.role = role;
  target.joinedAt = Date.now();
  // 角色写盘必须完成后才返回，否则"已加入"但重启后
  // 账号仍是旧角色。
  await setUserRole(target.email, role);
  const entry: AuditEntry = {
    id: uid("m"),
    actor,
    action: "接受邀请",
    target: target.name,
    detail: `以 ${role} 角色加入团队`,
    createdAt: Date.now(),
  };
  s.audit.unshift(entry);
  void persistTeamMember(target);
  void persistAuditEntry(entry);
  return projectMember(target);
}

/** Reject an invitation: drop the pending member row (active members are never
 *  touched). Returns false when there is nothing pending for that email.
 *  DB row deleted first; throws on failure so the invite stays retryable. */
export async function removeInvitedMemberByEmail(email: string, actor = "系统"): Promise<boolean> {
  seed();
  const s = store();
  const target = rawMemberByEmail(email);
  if (!target || target.status !== "invited") return false;
  const persisted = await deleteTeamMemberFromDb(target.id);
  if (persisted === false) throw new Error(`removeInvitedMemberByEmail: DB delete failed for ${target.id}`);
  s.members.delete(target.id);
  const entry: AuditEntry = {
    id: uid("m"),
    actor,
    action: "拒绝邀请",
    target: target.name,
    detail: "拒绝加入团队",
    createdAt: Date.now(),
  };
  s.audit.unshift(entry);
  void persistAuditEntry(entry);
  return true;
}

export async function updateMemberRole(
  id: string,
  role: Role,
  actor = "系统"
): Promise<Member | undefined> {
  seed();
  const s = store();
  const m = s.members.get(id);
  if (!m) return undefined;
  m.userId ??= findUserByEmail(m.email)?.id;
  const prev = m.role;
  m.role = role;
  // Keep the account role in sync: API authorization resolves the live user,
  // so this update is required for a role change to take effect. Await it so
  // the caller cannot report success before the new role is durable.
  await setUserRole(m.email, role);
  const entry: AuditEntry = {
    id: uid("m"),
    actor,
    action: "修改角色",
    target: m.name,
    detail: `角色由 ${prev} 调整为 ${role}`,
    createdAt: Date.now(),
  };
  s.audit.unshift(entry);
  void persistTeamMember(m);
  void persistAuditEntry(entry);
  return projectMember(m);
}

/** Remove a member. DB delete first; throws on failure so the route
 *  returns 5xx and the membership row cannot resurrect after restart. */
export async function removeMember(id: string, actor = "系统"): Promise<boolean> {
  seed();
  const s = store();
  const m = s.members.get(id);
  if (!m) return false;
  const persisted = await deleteTeamMemberFromDb(id);
  if (persisted === false) throw new Error(`removeMember: DB delete failed for ${id}`);
  const entry: AuditEntry = {
    id: uid("m"),
    actor,
    action: "移除成员",
    target: m.name,
    detail: `从团队移除 ${m.email}`,
    createdAt: Date.now(),
  };
  s.audit.unshift(entry);
  void persistAuditEntry(entry);
  // Revoke authority as well: a removed admin must not keep a live token with
  // admin capabilities (least privilege downgrade, not account deletion).
  await setUserRole(m.email, "viewer");
  return s.members.delete(id);
}

export function listAudit(): AuditEntry[] {
  seed();
  return [...store().audit].sort((a, b) => b.createdAt - a.createdAt);
}

export function getKbAccess(kbId: string, kbName: string): KbAccess {
  seed();
  const s = store();
  // Explicit kbAccess records only (seed data carries the demo defaults
  // keyed by deterministic KB id); no implicit runtime matching by KB name.
  void kbName;
  return s.kbAccess.get(kbId) ?? "view";
}

// ── per-KB member roles ─────────────────────────────────────────────
// Keys are account userIds (canonical member identity); legacy email-keyed
// rows are converted at hydration. Routes/frontend still use emails at the
// API boundary and map to userIds here.

/** The member's per-KB role override, or null when not set (inherit KB access). */
export function getKbMemberRole(kbId: string, userId: string): KbMemberRole | null {
  seed();
  const roles = store().kbMemberRoles.get(kbId);
  return roles?.[userId] ?? null;
}

/** Set/clear a member's role on a KB. `null` removes the override. */
export function setKbMemberRole(kbId: string, userId: string, role: KbMemberRole | null): void {
  seed();
  const s = store();
  const roles = s.kbMemberRoles.get(kbId) ?? {};
  if (role === null) {
    delete roles[userId];
  } else {
    roles[userId] = role;
  }
  if (Object.keys(roles).length === 0) s.kbMemberRoles.delete(kbId);
  else s.kbMemberRoles.set(kbId, roles);
  void persistTeam({ ...s.team, kbAccess: Object.fromEntries(s.kbAccess), kbMemberRoles: Object.fromEntries(s.kbMemberRoles) });
}

/** All per-KB member role overrides for a KB (keyed by userId). */
export function listKbMemberRoles(kbId: string): Record<string, KbMemberRole> {
  seed();
  return { ...(store().kbMemberRoles.get(kbId) ?? {}) };
}

/** Access-check options: BOTH fields are REQUIRED.
 *
 *  Tenant-boundary contract: the caller must be in the KB's workspace.
 *  These were optional in gated on "both supplied" - so any call site
 *  that forgot one silently disabled isolation (the root cause of the
 *  cross-tenant read in `documents/[docId]/route.ts`). Making them required
 *  moves the guarantee to the type system: `npx tsc --noEmit` (CI `quality`
 *  job) now fails on a call site that omits the tenant boundary. */
export interface KbAccessCheckOpts {
  /** The requesting user's resolved workspace (RequestUser.workspaceId). */
  callerWorkspaceId: string;
  /** The KB's owning workspace (KnowledgeBase.workspaceId). */
  kbWorkspaceId: string;
}

/** Resolve the per-user facts the policy needs for a KB: the member's per-KB
 *  role override (keyed by email) and the KB's effective shared access.
 *  Data adapter for `@/lib/auth/policy` — precedence rules live there,
 *  not here. Shared with the KB store's document-level checks. */
export function getKbAccessFacts(kbId: string, kbName: string, userId: string): KbAccessFacts {
  return {
    memberRole: getKbMemberRole(kbId, userId),
    kbAccess: getKbAccess(kbId, kbName),
  };
}

/** Can the user VIEW (read) this KB? Delegates to `decideKbAccess`
 *  (owner always; per-KB role grants view; shared access must not be private;
 *  workspace mismatch denies outright). */
export function canViewKb(
  kbId: string,
  kbName: string,
  userId: string,
  ownerId: string,
  opts: KbAccessCheckOpts
): boolean {
  return decideKbAccess({
    actor: { id: userId, workspaceId: opts.callerWorkspaceId },
    kb: { ownerId, workspaceId: opts.kbWorkspaceId },
    facts: getKbAccessFacts(kbId, kbName, userId),
    mode: "view",
  });
}

/** Can the user EDIT (upload/modify) this KB? Delegates to `decideKbAccess`
 *  (owner always; per-KB editor role; or shared access "edit"). */
export function canEditKb(
  kbId: string,
  kbName: string,
  userId: string,
  ownerId: string,
  opts: KbAccessCheckOpts
): boolean {
  return decideKbAccess({
    actor: { id: userId, workspaceId: opts.callerWorkspaceId },
    kb: { ownerId, workspaceId: opts.kbWorkspaceId },
    facts: getKbAccessFacts(kbId, kbName, userId),
    mode: "edit",
  });
}

/** Single entry point for route/lib access checks: workspace IDs are taken
 *  from the user/KB objects, so callers cannot forget the tenant boundary. */
export function canAccessKb(
  user: { id: string; workspaceId: string },
  kb: { id: string; name: string; ownerId: string; workspaceId: string },
  mode: "view" | "edit" = "view"
): boolean {
  const opts = { callerWorkspaceId: user.workspaceId, kbWorkspaceId: kb.workspaceId };
  return mode === "edit"
    ? canEditKb(kb.id, kb.name, user.id, kb.ownerId, opts)
    : canViewKb(kb.id, kb.name, user.id, kb.ownerId, opts);
}

export function setKbAccess(kbId: string, access: KbAccess): void {
  seed();
  const s = store();
  s.kbAccess.set(kbId, access);
  void persistTeam({ ...s.team, kbAccess: Object.fromEntries(s.kbAccess), kbMemberRoles: Object.fromEntries(s.kbMemberRoles) });
}
