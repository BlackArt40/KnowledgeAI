import type { Subscription, Invoice, Usage, UsagePoint, Order, PlanId, PayMethod } from "@kai/shared/billing/types";
import { getPlan } from "@kai/shared/billing/plans";
import { getUserById } from "@/lib/auth/store";
import { resolveWorkspace, getDefaultWorkspace } from "@/lib/workspace/store";
import { persistInvoice, persistOrder, persistSubscription, deleteBillingDataFromDb, bumpWorkspaceUsage, bumpUserUsage } from "@/lib/db/persist";
import { uid } from "@/lib/ids";
import { log } from "@/lib/obs/log";
import { createEmptyBillingStore } from "@/lib/db/store-factories";


// ── Per-user billing store ───────────────────────────────────────────────
// Subscriptions, invoices, and orders are all tracked per-user so each user
// sees only their own billing data.

type Store = {
  subscriptionsByUser: Map<string, Subscription>;
  invoicesByUser: Map<string, Invoice[]>;
  orders: Map<string, Order & { userId: string }>;
  usageByUser: Map<string, Usage>;
  seeded: boolean;
};

const g = globalThis as unknown as { __KAI_BILLING_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_BILLING_STORE__) {
    g.__KAI_BILLING_STORE__ = createEmptyBillingStore();
  } else if (!g.__KAI_BILLING_STORE__.subscriptionsByUser) {
    // HMR migration: old singleton shape → re-init per-user maps.
    g.__KAI_BILLING_STORE__ = createEmptyBillingStore();
  }
  return g.__KAI_BILLING_STORE__;
}

function monthStart() {
  const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime();
}
function monthEnd() {
  const d = new Date(); d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); return d.getTime();
}

function dayLabel(offset = 0): string {
  const d = new Date(); d.setDate(d.getDate() - offset);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function labelFor(method: PayMethod): string {
  return method === "wechat" ? "微信支付" : method === "alipay" ? "支付宝" : "信用卡";
}

// A fresh per-user usage meter.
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

// Derive a default subscription from the caller's effective workspace plan.
// 2026-11-30: 改用工作区套餐 —— 套餐自 P4-3 起属于 Workspace（`setWorkspacePlan`），
// users.plan 列已随 migration `20261130120000_drop_user_plan` 删除。口径与
// admin/store.effectivePlan 和 /api/auth/me 一致。
function defaultSubscription(userId: string): Subscription {
  const user = getUserById(userId);
  const plan = (user ? resolveWorkspace(user.id, user.email)?.plan : undefined) ?? "free";
  const planDef = getPlan(plan);
  return {
    plan,
    status: "active",
    periodStart: monthStart(),
    periodEnd: monthEnd(),
    seats: planDef.seats ?? 1,
    paymentMethod: undefined,
    cancelAtPeriodEnd: false,
  };
}

function seed() {
  const s = store();
  if (s.seeded) return;
  s.seeded = true;
  const now = Date.now();
  const day = 1000 * 60 * 60 * 24;

  // 演示订阅统一跟随默认工作区套餐（ws_default = pro）：订阅记录若与工作区
  // 套餐不一致，账单页（订阅档位）会和 /api/auth/me、侧栏徽标（工作区套餐）
  // 显示两个不同的档位（曾出现 owner 账单 enterprise、界面 pro）。
  const demoPlan = getDefaultWorkspace().plan;
  const demoPrice = getPlan(demoPlan).price ?? 0;
  const seedUsers = [
    { id: "usr_owner", plan: demoPlan, price: demoPrice },
    { id: "usr_admin", plan: demoPlan, price: demoPrice },
    { id: "usr_editor", plan: demoPlan, price: demoPrice },
    // viewer：不单独开订阅/发票 —— 作为工作区成员由 defaultSubscription 继承
    // 工作区套餐，不会出现「界面 pro / 账单 free」。
  ];

  for (const su of seedUsers) {
    s.subscriptionsByUser.set(su.id, {
      plan: su.plan,
      status: "active",
      periodStart: monthStart(),
      periodEnd: monthEnd(),
      seats: su.plan === "enterprise" ? 50 : 10,
      paymentMethod: { type: "alipay", label: "支付宝" },
      cancelAtPeriodEnd: false,
    });

    // 5 past monthly invoices
    const invoices: Invoice[] = [];
    for (let i = 1; i <= 5; i++) {
      invoices.push({
        id: `INV-${su.id.slice(4)}-${2026000 + i}`,
        date: now - i * 30 * day,
        amount: su.price,
        plan: su.plan,
        status: "paid",
        method: "alipay",
      });
    }
    s.invoicesByUser.set(su.id, invoices);
  }
}

// ── Subscription ─────────────────────────────────────────────────────────

export function getSubscription(userId: string): Subscription {
  seed();
  const s = store();
  return s.subscriptionsByUser.get(userId) ?? defaultSubscription(userId);
}

export function cancelSubscription(userId: string): Subscription {
  seed();
  const s = store();
  const sub = s.subscriptionsByUser.get(userId) ?? defaultSubscription(userId);
  sub.cancelAtPeriodEnd = true;
  sub.status = "canceled";
  s.subscriptionsByUser.set(userId, sub);
  return sub;
}

export function resumeSubscription(userId: string): Subscription {
  seed();
  const s = store();
  const sub = s.subscriptionsByUser.get(userId) ?? defaultSubscription(userId);
  sub.cancelAtPeriodEnd = false;
  sub.status = "active";
  s.subscriptionsByUser.set(userId, sub);
  return sub;
}

// ── Invoices ─────────────────────────────────────────────────────────────

export function listInvoices(userId: string): Invoice[] {
  seed();
  const s = store();
  return [...(s.invoicesByUser.get(userId) ?? [])].sort((a, b) => b.date - a.date);
}

/** Admin: list ALL invoices across all users (for revenue trend). */
export function listAllInvoices(): Invoice[] {
  seed();
  const s = store();
  const all: Invoice[] = [];
  for (const invs of s.invoicesByUser.values()) all.push(...invs);
  return all.sort((a, b) => b.date - a.date);
}

// ── Usage (per-user, unchanged) ──────────────────────────────────────────

export function getUsage(userId: string): Usage {
  seed();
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
  // P1: per-user counters must survive restarts (billing page / admin totals).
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
  // P4-3: also meter per-workspace (tenant) usage.
  if (workspaceId) {
    const w = getWorkspaceUsage(workspaceId);
    w.qaUsed += 1;
    // P1: quota counters were memory-only (restart reset every workspace).
    void bumpWorkspaceUsage(workspaceId, "qa");
    // P7-1: fire the usage.alert webhook once per workspace+limit crossing.
    void maybeEmitUsageAlert(workspaceId);
  }
}

// ── P7-1: usage.alert webhook ─────────────────────────────────────────────
// Fire once per (workspace, plan limit) crossing so subscribers aren't spammed
// on every request after the threshold. The workspace plan's qaLimit (null =
// unlimited) gates the alert; demo mode defaults to free (100 QA / month).
//
// Dedup state lives on globalThis (like every other store in this codebase):
// a module-level Map would be per-process in a multi-instance deployment and
// each instance would fire its own alert on the same crossing.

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
    if (!planDef.qaLimit) return; // unlimited plans never alert
    const usage = getWorkspaceUsage(workspaceId);
    if (usage.qaUsed < planDef.qaLimit) return;
    const alertedWs = alertedWsStore();
    if (alertedWs.get(workspaceId) === planDef.qaLimit) return; // already alerted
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
    log.warn({ err }, "[billing] usage alert emit failed");
  }
}

// ── P4-3: workspace (tenant) usage ─────────────────────────────────────────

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

/** Meter an agent task for a workspace (P4-3). */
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

/** Meter storage for a workspace (P4-3). */
export function recordWorkspaceStorage(workspaceId: string, bytes: number): void {
  getWorkspaceUsage(workspaceId).storageBytes = Math.max(0, bytes);
}

// ── Orders + payment ─────────────────────────────────────────────────────

export function createOrder(plan: PlanId, method: PayMethod, userId: string): Order {
  seed();
  const p = getPlan(plan);
  const order: Order & { userId: string } = {
    id: uid("ord"),
    plan,
    amount: p.price ?? 0,
    method,
    status: "pending",
    createdAt: Date.now(),
    userId,
  };
  store().orders.set(order.id, order);
  void persistOrder(order);
  return order;
}

export function getOrder(orderId: string): (Order & { userId: string }) | undefined {
  seed();
  return store().orders.get(orderId);
}

export function payOrder(orderId: string, userId: string): { order: Order; success: boolean } {
  seed();
  const s = store();
  const order = s.orders.get(orderId);
  if (!order || order.userId !== userId) return { order: {} as Order, success: false };
  // M-11: idempotency - a Stripe webhook retry (or a double simulate-pay)
  // must not re-charge / re-write the subscription a second time.
  if (order.status === "paid") return { order, success: true };
  order.status = "paid";

  const planDef = getPlan(order.plan);

  // 只写订阅记录 + 工作区套餐（API 路由里的 setWorkspacePlan）。
  // 不再回写 users.plan：多租户下套餐是工作区级，回写会让「付款人 pro、
  // 队友 free」两个真相并存（历史上正是这条写入造成的展示矛盾）。

  // Update per-user subscription.
  s.subscriptionsByUser.set(userId, {
    plan: order.plan,
    status: "active",
    periodStart: Date.now(),
    periodEnd: monthEnd(),
    seats: planDef.seats ?? 1,
    paymentMethod: { type: order.method, label: labelFor(order.method) },
    cancelAtPeriodEnd: false,
  });

  // Create per-user invoice.
  const invoices = s.invoicesByUser.get(userId) ?? [];
  invoices.unshift({
    id: `INV-${userId.slice(4)}-${Date.now().toString().slice(-6)}`,
    date: Date.now(),
    amount: planDef.price ?? 0,
    plan: order.plan,
    status: "paid",
    method: order.method,
  });
  s.invoicesByUser.set(userId, invoices);

  // Write-through so a restart (or a payment webhook arriving after one)
  // never loses the paid order, subscription state, or invoice history.
  void persistOrder(order);
  const sub = s.subscriptionsByUser.get(userId);
  if (sub) {
    void persistSubscription({
      userId,
      plan: sub.plan,
      status: sub.status,
      periodStart: sub.periodStart,
      periodEnd: sub.periodEnd,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      paymentMethod: order.method,
    });
  }
  const invoice = invoices[0];
  void persistInvoice({
    id: invoice.id,
    userId,
    amount: invoice.amount,
    plan: invoice.plan,
    status: invoice.status,
    method: invoice.method,
    date: invoice.date,
  });

  return { order, success: true };
}

/** Delete all billing data for a user (account deletion).
 *  P1-2: DB first; throws on failure so callers abort before dropping memory. */
export async function deleteBillingData(userId: string): Promise<void> {
  const persisted = await deleteBillingDataFromDb(userId);
  if (persisted === false) throw new Error(`deleteBillingData: DB delete failed for ${userId}`);
  const s = store();
  s.subscriptionsByUser.delete(userId);
  s.invoicesByUser.delete(userId);
  s.usageByUser.delete(userId);
  // Delete user's orders
  for (const [id, order] of s.orders) {
    if (order.userId === userId) s.orders.delete(id);
  }
}
