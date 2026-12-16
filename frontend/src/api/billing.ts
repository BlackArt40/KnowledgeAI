// 订阅计费 API（V4，契约与 /api/billing* /api/usage 冻结一致）。套餐目录、
// 对比表与状态/支付方式标签单源复用 src/lib/billing/{types,plans}（纯 TS）。
import { ApiError, request } from "./client";
import type { Invoice, PayMethod, Plan, PlanId, Subscription, Usage } from "@kai/shared/billing/types";

export type { Invoice, PayMethod, Plan, PlanId, Subscription, Usage } from "@kai/shared/billing/types";

/** 当前工作区（租户）计费口径：套餐属于工作区，订阅记录属于付款人。 */
export interface BillingWorkspace {
  id: string;
  name: string;
  plan: PlanId;
  usage: {
    workspaceId: string;
    qaUsed: number;
    agentTasks: number;
    storageBytes: number;
  };
}

export interface BillingData {
  subscription: Subscription;
  usage: Usage;
  invoices: Invoice[];
  plans: Plan[];
  /** 当前工作区套餐 + 计量；无法解析租户时为 null。 */
  workspace?: BillingWorkspace | null;
}

export interface WorkspaceUsage {
  usage: {
    workspaceId: string;
    qaUsed: number;
    qaLimit: number | null;
    storageUsed: number;
    storageLimit: number | null;
    agentTasks: number;
    agentLimit: number | null;
    kbCount: number;
  };
  plan: string;
  /** 每用户计量（含 QA/API 趋势序列） */
  userUsage?: Usage;
  /** 成员维度明细：仅 owner/admin（member.manage）返回 */
  members?: {
    email: string;
    name: string;
    role: string;
    linked: boolean;
    qaUsed: number;
    apiCalls: number;
    agentTasks: number;
  }[];
}

export async function fetchBilling(): Promise<BillingData> {
  return request<BillingData>("/api/billing");
}

/** 创建待支付订单 { plan, method } → { order }。 */
export async function checkoutOrder(
  plan: PlanId,
  method: PayMethod
): Promise<{ order: { id: string }; checkout?: unknown }> {
  return request("/api/billing/checkout", { method: "POST", body: { plan, method } });
}

/** 模拟支付（确认网关回调）→ 升级订阅 + 生成账单。 */
export async function payOrder(id: string): Promise<{ success?: boolean }> {
  return request(`/api/billing/checkout/${encodeURIComponent(id)}`, { method: "POST" });
}

/** 取消 / 恢复订阅 { action: "cancel" | "resume" }。 */
export function cancelResume(action: "cancel" | "resume"): Promise<unknown> {
  return request("/api/billing/cancel", { method: "POST", body: { action } });
}

export async function fetchUsage(): Promise<WorkspaceUsage> {
  return request<WorkspaceUsage>("/api/usage");
}

/** 支付 / 订阅变更的角色闸门：后端只放行 owner/admin，其余角色一律 403。 */
const BILLING_MANAGE_ROLES = ["owner", "admin"];

/** 当前角色能否发起支付或变更订阅（用于隐藏/禁用可点击入口）。 */
export function canManageBilling(role: string | null | undefined): boolean {
  return !!role && BILLING_MANAGE_ROLES.includes(role);
}

/** 403 = 权限不足（角色非 owner/admin），必须与通用失败分开提示。 */
export function isBillingForbidden(e: unknown): boolean {
  return e instanceof ApiError && e.status === 403;
}
