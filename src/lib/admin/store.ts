import type { AdminUser, AdminOverview, KbMonitor, SystemConfig, UserStatus } from "@kai/shared/admin/types";
import {
  listUsers as authListUsers,
  getUserById,
  setUserStatus as authSetUserStatus,
  deleteUser as authDeleteUser,
} from "@/lib/auth/store";
import { listAllKbs, listDocuments, totalStorageBytes, listKbs as listKbsByOwner } from "@/lib/kb/store";
import { deleteKb } from "@/lib/kb/lifecycle";
import { getUsage, deleteUsageData } from "@/lib/usage/store";
import { listAllTasksForAdmin, deleteAllTasks } from "@/lib/agent/store";
import { deleteAllConversations } from "@/lib/chat/store";
import { deleteSecurityData } from "@/lib/security/store";
import {
  deleteWorkspacesOwnedBy,
  listAllWorkspaces,
  removeMemberEverywhere,
  resolveWorkspace,
  type WorkspacePlan,
} from "@/lib/workspace/store";
import { persistSystemConfig } from "@/lib/db/persist";
import { setConfig } from "@/lib/config/store";

/**
 * 用户所处工作区的生效套餐。 起套餐是工作区级（升级 → setWorkspacePlan）；
 * 用户级 users.plan 列已删除，这里是唯一口径。
 */
function effectivePlan(u: { id: string; email: string }): WorkspacePlan {
  return resolveWorkspace(u.id)?.plan ?? "free";
}

// ── Users ────────────────────────────────────────────────────────────────

/** Build AdminUser records from the real auth store, enriched with KB/doc
 *  counts from the KB store and QA usage from the billing store. */
export function listUsers(): AdminUser[] {
  const users = authListUsers();
  return users.map((u) => {
    const userKbs = listAllKbs().filter((kb) => kb.ownerId === u.id);
    const docs = userKbs.reduce((sum, kb) => sum + listDocuments(kb.id).length, 0);
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      plan: effectivePlan(u),
      status: (u.status ?? "active") as UserStatus,
      role: u.role,
      kbs: userKbs.length,
      docs,
      lastActive: u.lastLoginAt ?? u.createdAt,
      joinedAt: u.createdAt,
    };
  }).sort((a, b) => b.joinedAt - a.joinedAt);
}

export async function setUserStatus(id: string, status: UserStatus): Promise<AdminUser | null> {
  const updated = await authSetUserStatus(id, status);
  if (!updated) return null;
  // Re-derive the enriched record.
  const userKbs = listAllKbs().filter((kb) => kb.ownerId === updated.id);
  const docs = userKbs.reduce((sum, kb) => sum + listDocuments(kb.id).length, 0);
  return {
    id: updated.id,
    name: updated.name,
    email: updated.email,
    plan: effectivePlan(updated),
    status,
    role: updated.role,
    kbs: userKbs.length,
    docs,
    lastActive: updated.lastLoginAt ?? updated.createdAt,
    joinedAt: updated.createdAt,
  };
}

/**
 * 彻底删除一个账号及其数据（管理员操作）。
 *
 * 与自助删号（DELETE /api/auth/me）同口径：KB → 会话 → Agent 任务 → 安全数据
 * → 计费数据 → 成员关系 → 个人工作区 → 用户行。区别是这里不限制 role，
 * Owner 保护与「不能删自己」由路由层判断（那里知道 actor）。
 * 返回 false 表示用户不存在。
 */
export async function deleteUserDeep(id: string): Promise<boolean> {
  const user = getUserById(id);
  if (!user) return false;
  for (const kb of listKbsByOwner(user.id)) await deleteKb(kb.id);
  await deleteAllConversations(user.id);
  await deleteAllTasks(user.id);
  await deleteSecurityData(user.id);
  await deleteUsageData(user.id);
  await removeMemberEverywhere(user.id);
  await deleteWorkspacesOwnedBy(user.id);
  await authDeleteUser(user.id);
  return true;
}

// ── Overview stats ───────────────────────────────────────────────────────

const DAY = 86400000;
const PLAN_PRICE: Record<string, number> = { free: 0, pro: 49, enterprise: 299 };

function monthLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月`;
}

export function getOverview(): AdminOverview {
  const users = authListUsers();
  const allKbs = listAllKbs();
  const allTasks = listAllTasksForAdmin();
  const now = Date.now();
  const monthStart = (() => { const d = new Date(); d.setDate(1); d.setHours(0,0,0,0); return d.getTime(); })();

  // Active = logged in within 30 days (fallback to createdAt if never logged in)
  const active30d = users.filter(
    (u) => (u.lastLoginAt ?? u.createdAt) > now - 30 * DAY
  ).length;

  // Monthly revenue: 按工作区计费（套餐挂在工作区上），同一工作区只计一次；
  // 所有者被封禁的工作区不计费（与「非封禁用户才计费」的旧口径一致）。
  const bannedIds = new Set(users.filter((u) => (u.status ?? "active") === "banned").map((u) => u.id));
  const monthlyRevenue = listAllWorkspaces()
    .filter((ws) => !bannedIds.has(ws.ownerId))
    .reduce((sum, ws) => sum + (PLAN_PRICE[ws.plan] ?? 0), 0);

  // Total docs across all KBs
  const totalDocs = allKbs.reduce((sum, kb) => sum + listDocuments(kb.id).length, 0);

  // QA this month: sum of all users' qaUsed
  const qaThisMonth = users.reduce((sum, u) => sum + getUsage(u.id).qaUsed, 0);

  // Agent tasks this month
  const agentTasksThisMonth = allTasks.filter((t) => t.createdAt >= monthStart).length;

  // Storage in GB
  const storageBytes = totalStorageBytes();
  const storageUsedGb = +(storageBytes / 1e9).toFixed(1);

  // Plan MRR trend from real workspace creation dates + current plan catalog
  // (no billing invoices / seeded payment history on mainline).
  const allWs = listAllWorkspaces();
  const trend: { month: string; revenue: number }[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(); d.setMonth(d.getMonth() - i, 1); d.setHours(0,0,0,0);
    const start = d.getTime();
    const nextD = new Date(d); nextD.setMonth(nextD.getMonth() + 1);
    const end = nextD.getTime();
    const label = monthLabel(start);
    const revenue = i === 0
      ? monthlyRevenue
      : allWs
          .filter((ws) => ws.createdAt < end && !bannedIds.has(ws.ownerId))
          .reduce((sum, ws) => sum + (PLAN_PRICE[ws.plan] ?? 0), 0);
    trend.push({ month: label, revenue });
  }

  // Recent signups: last 6 users by createdAt
  const recentSignups = [...users]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 6)
    .map((u) => {
      const userKbs = listAllKbs().filter((kb) => kb.ownerId === u.id);
      const docs = userKbs.reduce((sum, kb) => sum + listDocuments(kb.id).length, 0);
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        plan: effectivePlan(u),
        status: (u.status ?? "active") as UserStatus,
        role: u.role,
        kbs: userKbs.length,
        docs,
        lastActive: u.lastLoginAt ?? u.createdAt,
        joinedAt: u.createdAt,
      };
    });

  return {
    stats: {
      totalUsers: users.length,
      activeUsers30d: active30d,
      totalKbs: allKbs.length,
      totalDocs,
      monthlyRevenue,
      qaThisMonth,
      agentTasksThisMonth,
      storageUsedGb,
    },
    recentSignups,
    revenueTrend: trend,
  };
}

// ── KB monitor ───────────────────────────────────────────────────────────

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function listKbs(): KbMonitor[] {
  const allKbs = listAllKbs();
  return allKbs.map((kb) => {
    const docs = listDocuments(kb.id);
    const owner = getUserById(kb.ownerId);
    const sizeBytes = docs.reduce((sum, d) => sum + Math.max(0, d.size), 0);
    // Status: "processing" if any doc is still processing, "error" if any
    // errored, otherwise "ready".
    const statuses = docs.map((d) => d.status);
    const status: KbMonitor["status"] = statuses.some((s) =>
      ["queued", "parsing", "chunking", "vectorizing"].includes(s)
    ) ? "processing"
      : statuses.some((s) => s === "failed") ? "error"
      : "ready";

    return {
      id: kb.id,
      name: kb.name,
      owner: owner?.name ?? "未知",
      docs: docs.length,
      size: formatSize(sizeBytes),
      status,
      queries: 0, // per-KB query tracking not yet implemented
      updatedAt: kb.updatedAt,
    };
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

// ── System config ─────────────────────────────────────────────────────────
// The config store lives in `@/lib/config/store` (dependency-free so
// security/2FA can read it without pulling in the admin module). Re-exported
// here for existing callers; persistence stays in this wrapper.

export { getConfig } from "@/lib/config/store";

export function updateConfig(patch: Partial<SystemConfig>): SystemConfig {
  const next = setConfig(patch);
  void persistSystemConfig(next);
  return next;
}
