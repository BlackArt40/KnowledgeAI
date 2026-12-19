import { NextResponse } from "next/server";
import { cancelSubscription, resumeSubscription } from "@/lib/billing/store";
import { getRequestUser } from "@/lib/auth/guard";
import { CancelSubscriptionRequest } from "@kai/shared/contracts/billing";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// POST /api/billing/cancel  { action: "cancel" | "resume" }
export const POST = withRoute("POST /api/billing/cancel", handlePOST);
async function handlePOST(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return apiUnauthorized();
  const parsed = await parseBody(req, CancelSubscriptionRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const sub = parsed.data.action === "resume" ? resumeSubscription(user.id) : cancelSubscription(user.id);
  return NextResponse.json({ subscription: sub });
}
