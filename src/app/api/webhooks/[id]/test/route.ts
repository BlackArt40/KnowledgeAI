import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import { getWebhookSubscription, auditWebhook } from "@/lib/webhooks/store";
import { withApiTrace } from "@/lib/obs/trace";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// POST /api/webhooks/[id]/test - enqueue a `ping` test delivery so the
// subscriber can verify the endpoint + HMAC signature end-to-end.
async function handlePOST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return apiUnauthorized();
  // P1-8: VIEWER must not trigger webhook deliveries - JWT sessions bypass
  // requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return apiForbidden();
  }
  const { id } = await ctx.params;

  const sub = getWebhookSubscription(id);
  if (!sub || sub.workspaceId !== u.workspaceId) {
    return apiNotFound("Webhook 不存在");
  }

  const { enqueue } = await import("@/lib/queue");
  await enqueue("webhook-deliver", {
    subscriptionId: sub.id,
    payload: {
      event: "ping",
      ts: Date.now(),
      data: { message: `来自 ${u.name} 的测试事件` },
    },
  });
  auditWebhook(u.id, u.name, "webhook.test", sub.id, "");
  return NextResponse.json({ ok: true });
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/webhooks test", () => handlePOST(req, ctx));
}
