import { NextResponse } from "next/server";
import { getSubscription, listInvoices, getUsage, getWorkspaceUsage } from "@/lib/billing/store";
import { PLANS } from "@kai/shared/billing/plans";
import { getRequestUser } from "@/lib/auth/guard";
import { getWorkspace } from "@/lib/workspace/store";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// GET /api/billing - subscription (org) + CURRENT user's usage + invoices + plans
// P4-3: also returns the current workspace's plan + usage (tenant billing).
export const GET = withRoute("GET /api/billing", handleGET);
async function handleGET(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return apiUnauthorized();
  const ws = getWorkspace(user.workspaceId);
  return NextResponse.json({
    subscription: getSubscription(user.id),
    usage: getUsage(user.id),
    invoices: listInvoices(user.id),
    plans: PLANS,
    workspace: ws
      ? {
          id: ws.id,
          name: ws.name,
          plan: ws.plan,
          usage: getWorkspaceUsage(ws.id),
        }
      : null,
  });
}
