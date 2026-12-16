import type { Team, Member, AuditEntry, Role, KbAccess, KbMemberRole } from "./types";
import { persistTeam, persistAuditEntry, persistTeamMember, deleteTeamMemberFromDb } from "@/lib/db/persist";
import { getUserById, setUserRole } from "@/lib/auth/store";
import { getWorkspace } from "@/lib/workspace/store";
import { listPendingInviteEmails } from "@/lib/team/invite-seats";
import { recordAudit } from "@/lib/security/audit";
import { uid } from "@/lib/ids";
import { createEmptyTeamStore } from "@/lib/db/store-factories";

type Store = {
  team: Team;
  members: Map<string, Member>;
  audit: AuditEntry[];
  kbAccess: Map<string, KbAccess>;
  /** P4-2: per-KB member role overrides (kbId -> userId -> role). */
  kbMemberRoles: Map<string, Record<string, KbMemberRole>>;
  seeded: boolean;
};

const g = globalThis as unknown as { __KAI_TEAM_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_TEAM_STORE__) {
    g.__KAI_TEAM_STORE__ = createEmptyTeamStore();
  } else {
    // HMR migration: stores created before P4-2 lack the per-KB role map.
    if (!g.__KAI_TEAM_STORE__.kbMemberRoles) g.__KAI_TEAM_STORE__.kbMemberRoles = new Map();
  }
  return g.__KAI_TEAM_STORE__;
}

// default access by KB name (applied when no explicit per-id access set)
const DEFAULT_ACCESS_BY_NAME: Record<string, KbAccess> = {
  "财务报告": "private",
  "运维手册": "edit",
  "HR 政策": "private",
};

function seed() {
  const s = store();
  if (s.seeded) return;
  s.seeded = true;
  const now = Date.now();
  const day = 1000 * 60 * 60 * 24;

  // First 4 members mirror the auth seed users (by email) so the team page
  // can correctly mark the logged-in user as "(你)". Extra members are demo data.
  const members: Array<Omit<Member, "id">> = [
    { name: "张明", email: "owner@knowledgeai.dev", role: "owner", status: "active", lastActiveAt: now - 1000 * 60 * 5, joinedAt: now - 90 * day },
    { name: "李芳", email: "admin@knowledgeai.dev", role: "admin", status: "active", lastActiveAt: now - 1000 * 60 * 60 * 2, joinedAt: now - 80 * day },
    { name: "王浩", email: "editor@knowledgeai.dev", role: "editor", status: "active", lastActiveAt: now - 1000 * 60 * 30, joinedAt: now - 60 * day },
    { name: "赵琳", email: "viewer@knowledgeai.dev", role: "viewer", status: "active", lastActiveAt: now - 2 * day, joinedAt: now - 30 * day },
    { name: "陈思雨", email: "chensiyu@knowledgeai.dev", role: "editor", status: "active", lastActiveAt: now - 1000 * 60 * 30, joinedAt: now - 60 * day },
    { name: "王浩然", email: "wanghaoran@knowledgeai.dev", role: "editor", status: "active", lastActiveAt: now - day, joinedAt: now - 45 * day },
    { name: "刘洋", email: "liuyang@knowledgeai.dev", role: "viewer", status: "active", lastActiveAt: now - 3 * day, joinedAt: now - 20 * day },
    { name: "张伟", email: "zhangwei@knowledgeai.dev", role: "viewer", status: "invited", lastActiveAt: now - 1000 * 60 * 60 * 6, joinedAt: now - 1000 * 60 * 60 * 6 },
  ];
  for (const m of members) {
    const member: Member = { ...m, id: uid("m") };
    s.members.set(member.id, member);
  }

  const audit: Array<Omit<AuditEntry, "id">> = [
    { actor: "王同学", action: "邀请成员", target: "张伟", detail: "以 Viewer 角色邀请加入团队", createdAt: now - 1000 * 60 * 60 * 6 },
    { actor: "李明轩", action: "创建知识库", target: "运维手册", detail: "新建知识库并上传 5 篇文档", createdAt: now - day },
    { actor: "陈思雨", action: "上传文档", target: "产品文档", detail: "上传 产品需求文档_v3.pdf", createdAt: now - 2 * day },
    { actor: "王同学", action: "修改角色", target: "王浩然", detail: "角色由 Viewer 调整为 Editor", createdAt: now - 5 * day },
    { actor: "李明轩", action: "运行调研", target: "Agent 调研", detail: "主题：竞品定价策略分析", createdAt: now - 6 * day },
    { actor: "陈思雨", action: "删除文档", target: "API 文档", detail: "删除旧版 openapi-v1.yaml", createdAt: now - 7 * day },
    { actor: "王同学", action: "团队设置", target: "团队信息", detail: "套餐升级为专业版", createdAt: now - 10 * day },
    { actor: "王同学", action: "创建团队", target: "KnowledgeAI 团队", detail: "创建团队并完成初始化", createdAt: now - 90 * day },
  ];
  for (const a of audit) s.audit.push({ ...a, id: uid("m") });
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
 * Team members, newest first.
 *
 * `workspaceId` scopes the result to that tenant's member emails (P1, review
 * 2026-11-19). The Prisma `Team` table is a single-tenant audit/role table,
 * while `Workspace` is the real tenant boundary - an unscoped list handed every
 * workspace's member emails + roles to any signed-in caller through
 * `GET /api/team`. Omit the argument only for genuinely platform-level callers
 * (notifications, seat accounting) that span tenants on purpose.
 */
export function listMembers(workspaceId?: string): Member[] {
  seed();
  const all = Array.from(store().members.values()).sort((a, b) => b.joinedAt - a.joinedAt);
  if (!workspaceId) return all;
  const ws = getWorkspace(workspaceId);
  if (!ws) return [];
  const emails = new Set(ws.members.map((e) => e.toLowerCase()));
  return all.filter((m) => emails.has(m.email.toLowerCase()));
}

export function getMember(id: string): Member | undefined {
  seed();
  return store().members.get(id);
}

/**
 * 租户边界校验（第 0 批止血）：团队成员行只按邮箱全局唯一，**不带 workspaceId**，
 * 因此 `updateMemberRole` / `removeMember` 只凭成员 id 就能改到任意租户的行 ——
 * A 租户的 owner/admin 可以改 B 租户成员的角色、甚至把对方移除（移除会把账号
 * 降级成 viewer）。管理动作必须先确认目标成员属于调用者的工作区。
 *
 * "属于"包含两种状态：已加入工作区的成员，以及**邀请该工作区、尚未接受**的
 * 待入群成员行（邀请先占席位，接受时才写进 ws.members，见 invite-seats）。
 * 只做校验，不改权限模型（角色矩阵/成员行归属的收敛另批处理）。
 */
export function isMemberInWorkspace(id: string, workspaceId: string): boolean {
  const member = getMember(id);
  if (!member) return false;
  const ws = getWorkspace(workspaceId);
  if (!ws) return false;
  const email = member.email.toLowerCase();
  if (ws.members.some((m) => m.toLowerCase() === email)) return true;
  return listPendingInviteEmails(workspaceId).includes(email);
}

/** Duplicate-invite guard / email-keyed lookups (case-insensitive). */
export function findMemberByEmail(email: string): Member | undefined {
  seed();
  const needle = email.trim().toLowerCase();
  return Array.from(store().members.values()).find((m) => m.email.toLowerCase() === needle);
}

export function inviteMember(
  input: { name: string; email: string; role: Role },
  actor = "系统",
  actorId: string | null = null
): Member {
  seed();
  const s = store();
  const member: Member = {
    id: uid("m"),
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
  recordAudit({
    actorId,
    actor,
    action: "team.member_invite",
    target: member.name,
    detail: `邀请 ${member.email} 加入团队（${member.role}）`,
  });
  void persistTeamMember(member);
  void persistAuditEntry({ ...entry, actorId });
  return member;
}

/** Accept an invitation: the invited email's member row becomes active and the
 *  account role follows (authorization reads the live user, not the display row). */
export async function activateMemberByEmail(
  email: string,
  role: Role,
  actor = "系统",
  actorId: string | null = null
): Promise<Member | undefined> {
  seed();
  const s = store();
  const target = findMemberByEmail(email);
  if (!target) return undefined;
  target.status = "active";
  target.role = role;
  target.joinedAt = Date.now();
  // P1（2026-11-19 审查）：角色写盘必须完成后才返回，否则"已加入"但重启后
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
  recordAudit({
    actorId,
    actor,
    action: "team.member_invite_accept",
    target: target.name,
    detail: `${target.email} 接受邀请（${role}）`,
  });
  void persistTeamMember(target);
  void persistAuditEntry({ ...entry, actorId });
  return target;
}

/** Reject an invitation: drop the pending member row (active members are never
 *  touched). Returns false when there is nothing pending for that email. */
export function removeInvitedMemberByEmail(
  email: string,
  actor = "系统",
  actorId: string | null = null
): boolean {
  seed();
  const s = store();
  const target = findMemberByEmail(email);
  if (!target || target.status !== "invited") return false;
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
  recordAudit({
    actorId,
    actor,
    action: "team.member_invite_revoke",
    target: target.name,
    detail: `${target.email} 的邀请已撤销/拒绝`,
  });
  void deleteTeamMemberFromDb(target.id);
  void persistAuditEntry({ ...entry, actorId });
  return true;
}

export async function updateMemberRole(
  id: string,
  role: Role,
  actor = "系统",
  actorId: string | null = null
): Promise<Member | undefined> {
  seed();
  const s = store();
  const m = s.members.get(id);
  if (!m) return undefined;
  const prev = m.role;
  m.role = role;
  // Keep the account role in sync: API authorization resolves the live user,
  // so without this a role change only edited a display row. Awaited so the
  // caller cannot report success before the new role is durable (P1, review
  // 2026-11-19).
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
  recordAudit({
    actorId,
    actor,
    action: "team.member_role_change",
    target: m.name,
    detail: `${m.email}: ${prev} → ${role}`,
  });
  void persistTeamMember(m);
  void persistAuditEntry({ ...entry, actorId });
  return m;
}

export function removeMember(
  id: string,
  actor = "系统",
  actorId: string | null = null
): boolean {
  seed();
  const s = store();
  const m = s.members.get(id);
  if (!m) return false;
  const entry: AuditEntry = {
    id: uid("m"),
    actor,
    action: "移除成员",
    target: m.name,
    detail: `从团队移除 ${m.email}`,
    createdAt: Date.now(),
  };
  s.audit.unshift(entry);
  recordAudit({
    actorId,
    actor,
    action: "team.member_remove",
    target: m.name,
    detail: `从团队移除 ${m.email}`,
  });
  void persistAuditEntry({ ...entry, actorId });
  void deleteTeamMemberFromDb(id);
  // Revoke authority as well: a removed admin must not keep a live token with
  // admin capabilities (least privilege downgrade, not account deletion).
  setUserRole(m.email, "viewer");
  return s.members.delete(id);
}

export function listAudit(): AuditEntry[] {
  seed();
  return [...store().audit].sort((a, b) => b.createdAt - a.createdAt);
}

export function getKbAccess(kbId: string, kbName: string): KbAccess {
  seed();
  const s = store();
  return s.kbAccess.get(kbId) ?? DEFAULT_ACCESS_BY_NAME[kbName] ?? "view";
}

// ── P4-2: per-KB member roles ─────────────────────────────────────────────
// Keys are member EMAILS (stable, known to both the team panel and the auth
// layer; auth user ids are opaque to the team store).

/** The member's per-KB role override, or null when not set (inherit KB access). */
export function getKbMemberRole(kbId: string, email: string): KbMemberRole | null {
  seed();
  const roles = store().kbMemberRoles.get(kbId);
  return roles?.[email] ?? null;
}

/** Set/clear a member's role on a KB (P4-2). `null` removes the override. */
export function setKbMemberRole(kbId: string, email: string, role: KbMemberRole | null): void {
  seed();
  const s = store();
  const roles = s.kbMemberRoles.get(kbId) ?? {};
  if (role === null) {
    delete roles[email];
  } else {
    roles[email] = role;
  }
  if (Object.keys(roles).length === 0) s.kbMemberRoles.delete(kbId);
  else s.kbMemberRoles.set(kbId, roles);
  void persistTeam({ ...s.team, kbAccess: Object.fromEntries(s.kbAccess), kbMemberRoles: Object.fromEntries(s.kbMemberRoles) });
}

/** All per-KB member role overrides for a KB (keyed by email, team panel). */
export function listKbMemberRoles(kbId: string): Record<string, KbMemberRole> {
  seed();
  return { ...(store().kbMemberRoles.get(kbId) ?? {}) };
}

/** Access-check options (P1-1 / D3): BOTH fields are REQUIRED.
 *
 *  Tenant-boundary contract: the caller must be in the KB's workspace.
 *  These were optional in P1-1, gated on "both supplied" - so any call site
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

/** Can the user VIEW (read) this KB? Owner always; a per-KB role grants
 *  viewer/editor; otherwise falls back to the shared access (P4-2).
 *  A workspace mismatch denies access outright (cross-tenant isolation). */
export function canViewKb(
  kbId: string,
  kbName: string,
  userId: string,
  ownerId: string,
  opts: KbAccessCheckOpts
): boolean {
  if (opts.callerWorkspaceId !== opts.kbWorkspaceId) {
    return false;
  }
  if (ownerId === userId) return true;
  const user = getUserById(userId);
  const role = user ? getKbMemberRole(kbId, user.email) : null;
  if (role) return true; // viewer or editor override
  return getKbAccess(kbId, kbName) !== "private";
}

/** Can the user EDIT (upload/modify) this KB? Owner always; per-KB editor
 *  role grants edit; otherwise only when the shared access is "edit".
 *  A workspace mismatch denies access (see canViewKb). */
export function canEditKb(
  kbId: string,
  kbName: string,
  userId: string,
  ownerId: string,
  opts: KbAccessCheckOpts
): boolean {
  if (opts.callerWorkspaceId !== opts.kbWorkspaceId) {
    return false;
  }
  if (ownerId === userId) return true;
  const user = getUserById(userId);
  const role = user ? getKbMemberRole(kbId, user.email) : null;
  if (role === "editor") return true;
  return getKbAccess(kbId, kbName) === "edit";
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
