import { NextResponse } from "next/server";
import { cancelSubscription, resumeSubscription } from "@/lib/billing/store";
import { getRequestUser } from "@/lib/auth/guard";
import { CancelSubscriptionRequest } from "@kai/shared/contracts/billing";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

// POST /api/billing/cancel  { action: "cancel" | "resume" }
export async function POST(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const parsed = await parseBody(req, CancelSubscriptionRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const sub = parsed.data.action === "resume" ? resumeSubscription(user.id) : cancelSubscription(user.id);
  return NextResponse.json({ subscription: sub });
}
