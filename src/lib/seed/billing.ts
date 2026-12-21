// Demo seed data/builder: subscriptions + past invoices (pure module).
//
// No runtime imports of src modules (shared billing types/plans are package
// imports). Billing store calls applyDemoBillingSeed() only in demo mode.
import type { BillingStore } from "@/lib/db/store-factories";
import type { Invoice, PlanId, Subscription } from "@kai/shared/billing/types";
import { getPlan } from "@kai/shared/billing/plans";

function monthBounds(now: number): { start: number; end: number } {
  const start = new Date(now);
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setMonth(end.getMonth() + 1, 1);
  end.setHours(0, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

/** Populate subscriptions + 5 past monthly invoices for the demo users. */
export function applyDemoBillingSeed(s: BillingStore, demoPlan: PlanId, now = Date.now()): void {
  const day = 1000 * 60 * 60 * 24;
  const { start: periodStart, end: periodEnd } = monthBounds(now);
  const demoPrice = getPlan(demoPlan).price ?? 0;
  // 演示订阅统一跟随默认工作区套餐（ws_default = pro）：订阅记录若与工作区
  // 套餐不一致，账单页（订阅档位）会和 /api/auth/me、侧栏徽标（工作区套餐）
  // 显示两个不同的档位（曾出现 owner 账单 enterprise、界面 pro）。
  const seedUsers = [
    { id: "usr_owner", plan: demoPlan, price: demoPrice },
    { id: "usr_admin", plan: demoPlan, price: demoPrice },
    { id: "usr_editor", plan: demoPlan, price: demoPrice },
    // viewer：不单独开订阅/发票 —— 作为工作区成员由 defaultSubscription 继承
    // 工作区套餐，不会出现「界面 pro / 账单 free」。
  ];

  for (const su of seedUsers) {
    const subscription: Subscription = {
      plan: su.plan,
      status: "active",
      periodStart,
      periodEnd,
      seats: su.plan === "enterprise" ? 50 : 10,
      paymentMethod: { type: "alipay", label: "支付宝" },
      cancelAtPeriodEnd: false,
    };
    s.subscriptionsByUser.set(su.id, subscription);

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
