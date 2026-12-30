import type { Usage, UsagePoint } from "@kai/shared/billing/types";
import { getPlan } from "@kai/shared/billing/plans";
import { bumpWorkspaceUsage, bumpUserUsage, deleteUsageDataFromDb } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";
import { createEmptyUsageStore } from "@/lib/db/store-factories";
import { upgradeLegacyStores } from "@/lib/legacy/upgrade-legacy-stores";

// ── Usage metering store (per-user + per-workspace) ───────────────────────
// Billing checkout / subscriptions / invoices moved to the `appendix` branch.
// This module is the mainline usage-metering source: QA / API / agent counters,
// 14-day trends, storage bytes and the usage.alert quota-crossing webhook.

type Store = { usageByUser: Map<string, Usage> };

const g = globalThis as unknown as { __KAI_USAGE_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_USAGE_STORE__) g.__KAI_USAGE_STORE__ = createEmptyUsageStore();
  upgradeLegacyStores();
  return g.__KAI_USAGE_STORE__;
}

function dayLabel(offset = 0): string {
  const d = new Date(); d.setDate(d.getDate() - offset);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function emptyUsage(): Usage {
  const trend: UsagePoint[] = [];
  for (let i = 13; i >= 0; i--) trend.push({ date: dayLabel(i), qa: 0, api: 0, agent: 0 });
  return {
    qaUsed: 0, qaLimit: null,
    apiCalls: 0,
    storageUsed: 0, storageLimit: null,
    agentTasks: 0, agentLimit: null,
    trend,
  };
}

export function getUsage(userId: string): Usage {
  const s = store();
  let u = s.usageByUser.get(userId);
  if (!u) {
    u = emptyUsage();
    s.usageByUser.set(userId, u);
  }
  return u;
}

export function recordQa(userId: string, workspaceId?: string): void {
  const u = getUsage(userId);
  u.qaUsed += 1;
  u.apiCalls += 1;
  void bumpUserUsage(userId, "qa");
  const today = dayLabel(0);
  let pt = u.trend[u.trend.length - 1];
  if (!pt || pt.date !== today) {
    pt = { date: today, qa: 0, api: 0, agent: 0 };
    u.trend.push(pt);
    if (u.trend.length > 14) u.trend.shift();
  }
  pt.qa += 1;
  pt.api += 1;
  if (workspaceId) {
    const w = getWorkspaceUsage(workspaceId);
    w.qaUsed += 1;
    void bumpWorkspaceUsage(workspaceId, "qa");
    void maybeEmitUsageAlert(workspaceId);
  }
}

// Fire once per (workspace, plan limit) crossing so subscribers aren't spammed
// on every request after the threshold. Dedup state lives on globalThis so all
// bundles in the single replica share one crossing marker.
declare global {
  var __KAI_USAGE_ALERT_STORE__: Map<string, number> | undefined;
}

function alertedWsStore(): Map<string, number> {
  if (!globalThis.__KAI_USAGE_ALERT_STORE__) globalThis.__KAI_USAGE_ALERT_STORE__ = new Map();
  return globalThis.__KAI_USAGE_ALERT_STORE__;
}

async function maybeEmitUsageAlert(workspaceId: string): Promise<void> {
  try {
    const { getWorkspace } = await import("@/lib/workspace/store");
    const ws = getWorkspace(workspaceId);
    if (!ws) return;
    const planDef = getPlan(ws.plan);
    if (!planDef.qaLimit) return;
    const usage = getWorkspaceUsage(workspaceId);
    if (usage.qaUsed < planDef.qaLimit) return;
    const alertedWs = alertedWsStore();
    if (alertedWs.get(workspaceId) === planDef.qaLimit) return;
    alertedWs.set(workspaceId, planDef.qaLimit);
    const { emitWebhookEvent } = await import("@/lib/webhooks/store");
    await emitWebhookEvent(workspaceId, "usage.alert", {
      workspaceId,
      plan: ws.plan,
      usage: usage.qaUsed,
      limit: planDef.qaLimit,
    });
  } catch (err) {
    // metering is on the hot path - never throw
    log.warn({ err }, "[usage] usage alert emit failed");
  }
}

export interface WorkspaceUsage {
  workspaceId: string;
  qaUsed: number;
  agentTasks: number;
  storageBytes: number;
}

type WorkspaceUsageStore = Map<string, WorkspaceUsage>;
const gWs = globalThis as unknown as { __KAI_WS_USAGE_STORE__?: WorkspaceUsageStore };

function wsUsageStore(): WorkspaceUsageStore {
  if (!gWs.__KAI_WS_USAGE_STORE__) gWs.__KAI_WS_USAGE_STORE__ = new Map();
  return gWs.__KAI_WS_USAGE_STORE__;
}

export function getWorkspaceUsage(workspaceId: string): WorkspaceUsage {
  const s = wsUsageStore();
  let u = s.get(workspaceId);
  if (!u) {
    u = { workspaceId, qaUsed: 0, agentTasks: 0, storageBytes: 0 };
    s.set(workspaceId, u);
  }
  return u;
}

/** Meter an agent task for a workspace. */
export function recordAgentTask(workspaceId: string, userId?: string): void {
  getWorkspaceUsage(workspaceId).agentTasks += 1;
  void bumpWorkspaceUsage(workspaceId, "agent");
  if (userId) void bumpUserUsage(userId, "agent");
}

/** Hydrate a workspace's monthly counters from UsageDaily. */
export function hydrateWorkspaceUsage(
  workspaceId: string,
  qaUsed: number,
  agentTasks: number
): void {
  const u = getWorkspaceUsage(workspaceId);
  u.qaUsed = qaUsed;
  u.agentTasks = agentTasks;
}

/** Hydrate a user's monthly counters + 14-day trend from UserUsageDaily. */
export function hydrateUserUsage(
  userId: string,
  totals: { qa: number; api: number; agent: number },
  trend: UsagePoint[]
): void {
  const u = getUsage(userId);
  u.qaUsed = totals.qa;
  u.apiCalls = totals.api;
  u.agentTasks = totals.agent;
  u.trend = trend;
}

/** Meter storage for a workspace. */
export function recordWorkspaceStorage(workspaceId: string, bytes: number): void {
  getWorkspaceUsage(workspaceId).storageBytes = Math.max(0, bytes);
}

/** Delete all usage data for a user (account deletion).
 *  DB first; throws on failure so callers abort before dropping memory. */
export async function deleteUsageData(userId: string): Promise<void> {
  const persisted = await deleteUsageDataFromDb(userId);
  if (persisted === false) throw new Error(`deleteUsageData: DB delete failed for ${userId}`);
  store().usageByUser.delete(userId);
}
