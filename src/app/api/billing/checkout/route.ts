import { NextResponse } from "next/server";
import { createOrder } from "@/lib/billing/store";
import { getRequestUser } from "@/lib/auth/guard";
import { createCheckoutSession, isPaymentEnabled } from "@/lib/billing/provider";
import { PLANS } from "@kai/shared/billing/plans";
import { CheckoutRequest } from "@kai/shared/contracts/billing";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

// POST /api/billing/checkout  { plan, method } → create order + checkout session
export async function POST(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // P1: creating an order is a tenant billing action - only owner/admin may
  // start a checkout (viewer/editor must not mint orders for the workspace).
  // The same floor as the payment gate in checkout/[id].
  if (!["owner", "admin"].includes(user.role)) {
    return NextResponse.json({ error: "权限不足：仅 Owner/Admin 可发起支付" }, { status: 403 });
  }
  // P1-11: strict whitelist - an arbitrary plan string must never reach
  // createOrder. The contract allows only pro / enterprise and the three
  // payment methods; PLANS keeps it tied to the real catalog.
  const parsed = await parseBody(req, CheckoutRequest);
  if (!parsed.ok) return parsed.response;
  const { plan, method } = parsed.data;
  if (!PLANS.some((p) => p.id === plan)) {
    return NextResponse.json({ error: "plan 非法" }, { status: 400 });
  }
  const order = createOrder(plan, method, user.id);

  // If Stripe is configured, create a real checkout session
  if (isPaymentEnabled()) {
    const session = await createCheckoutSession(plan, method, order.id);
    return NextResponse.json({ order, checkout: session }, { status: 201 });
  }

  // Mock mode: client uses the 2-step flow (create → pay)
  return NextResponse.json({ order }, { status: 201 });
}
