import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import { getWebhookSubscription, auditWebhook } from "@/lib/webhooks/store";
import { apiNotFound } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// POST /api/webhooks/[id]/test - enqueue a `ping` test delivery so the
// subscriber can verify the endpoint + HMAC signature end-to-end.
async function handlePOST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "webhooks:write",
    minRole: "editor",
  });
  if (auth.error) return auth.error;
  const u = auth.user;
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

export const POST = withRoute("POST /api/webhooks/[id]/test", handlePOST);
