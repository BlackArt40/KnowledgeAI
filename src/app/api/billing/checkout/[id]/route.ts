import { NextResponse } from "next/server";
import { payOrder, getSubscription, listInvoices } from "@/lib/billing/store";
import { getRequestUser } from "@/lib/auth/guard";
import { isPaymentEnabled } from "@/lib/billing/provider";
import { setWorkspacePlan } from "@/lib/workspace/store";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// POST /api/billing/checkout/[id] → simulate payment
// P4-3: a successful payment also upgrades the current workspace's plan.
// P1-11: this endpoint is the MOCK simulator - it must never be reachable
// when a real payment gateway is configured. With Stripe, payment success is
// only ever confirmed by the signed webhook (/api/billing/webhook); leaving
// this open would let any logged-in user 0-pay self-upgrade to enterprise.
// 第 0 批止血：
//   1) 配置校验 —— 只有「未配置真实网关」的演示部署才允许模拟支付；一旦
//      STRIPE_SECRET_KEY 存在，付款成功只能由签名 webhook 确认（P1-11）。
//   2) 角色校验 —— 本接口会把工作区套餐直接改写（0 元升级），此前任何登录用户
//      （含 viewer）都能把自己的订单"付"掉并把整个租户升到 enterprise。
//      套餐是工作区级的计费动作，只允许 Owner/Admin 触发。
export async function POST(_req: Request, { params }: Params) {
  const { id } = await params;
  const user = await getRequestUser(_req);
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (isPaymentEnabled()) {
    return NextResponse.json({ error: "支付网关已启用，请使用真实支付流程" }, { status: 403 });
  }
  if (!["owner", "admin"].includes(user.role)) {
    return NextResponse.json({ error: "权限不足：仅 Owner/Admin 可变更工作区套餐" }, { status: 403 });
  }
  const { order, success } = payOrder(id, user.id);
  if (!success) return NextResponse.json({ error: "订单不存在" }, { status: 404 });
  if (order.plan === "pro" || order.plan === "enterprise") {
    setWorkspacePlan(user.workspaceId, order.plan);
  }
  return NextResponse.json({ order, subscription: getSubscription(user.id), invoices: listInvoices(user.id), success: true });
}
