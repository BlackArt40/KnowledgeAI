import { NextResponse } from "next/server";
import { cancelSubscription, resumeSubscription } from "@/lib/billing/store";
import { requireRole } from "@/lib/auth/guard";
import { CancelSubscriptionRequest } from "@kai/shared/contracts/billing";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

// POST /api/billing/cancel  { action: "cancel" | "resume" }
// 订阅变更（取消 / 恢复）与支付、创建订单同一权限口径：仅 owner/admin 可操作，
// 其余角色 403（仅 error 文案，不带 code 字段——前端按状态码判定）。
// 注意：恢复订阅走的是本路由的 action="resume"，没有独立的 /api/billing/resume。
export async function POST(req: Request) {
  const guard = await requireRole(req, ["owner", "admin"]);
  if (guard.error) return guard.error;
  const user = guard.user;
  const parsed = await parseBody(req, CancelSubscriptionRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const sub = parsed.data.action === "resume" ? resumeSubscription(user.id) : cancelSubscription(user.id);
  return NextResponse.json({ subscription: sub });
}
