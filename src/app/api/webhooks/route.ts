import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import { resolveSafeUrl } from "@/lib/security/ssrf";
import {
  createWebhookSubscription,
  listWebhookSubscriptions,
  listDeliveryRecords,
  isValidWebhookUrl,
  auditWebhook,
} from "@/lib/webhooks/store";
import { CreateWebhookRequest } from "@kai/shared/contracts/webhooks";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// Versioned public API: webhook subscription management.
// Authenticated via JWT session or API key. API-key callers MUST carry the
// `webhooks:write` scope (JWT sessions pass - they already hold full
// privileges). NOTE: a subscription URL is a credential-ish endpoint -
// creating/updating it is audited (webhook.create / webhook.delete).

async function handleGET(req: Request) {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "webhooks:write",
    minRole: "editor",
  });
  if (auth.error) return auth.error;
  const u = auth.user;
  const subs = listWebhookSubscriptions(u.workspaceId);
  return NextResponse.json({
    webhooks: subs,
    // deliveries are tenant-scoped - never list across workspaces
    deliveries: listDeliveryRecords(u.workspaceId, undefined, 30),
  });
}

async function handlePOST(req: Request) {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "webhooks:write",
    minRole: "editor",
  });
  if (auth.error) return auth.error;
  const u = auth.user;

  const parsed = await parseBody(req, CreateWebhookRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!isValidWebhookUrl(body.url)) {
    return apiBadRequest("Webhook 地址必须是 http/https URL");
  }
  // Reject private / loopback / link-local targets (SSRF via webhook
  // delivery - the server would POST to an internal service on every event).
  // The dev-only relaxation for the 127.0.0.1 acceptance receiver lives inside
  // `resolveSafeUrl` (SSRF_ALLOW_PRIVATE_HOSTS, never in production) - this
  // business path deliberately has no "skip the check" argument.
  try {
    await resolveSafeUrl(body.url);
  } catch {
    return apiBadRequest("Webhook 地址禁止指向内网/回环地址");
  }

  const sub = createWebhookSubscription({
    userId: u.id,
    workspaceId: u.workspaceId,
    name: body.name ?? "未命名",
    url: body.url,
    secret: body.secret,
    events: body.events,
  });
  if (!sub) return apiBadRequest("创建失败");

  auditWebhook(u.id, u.name, "webhook.create", sub.id, `events=${sub.events.join(",")} url=${sub.url}`);
  return NextResponse.json({ webhook: sub }, { status: 201 });
}

export const GET = withRoute("api /api/webhooks GET", handleGET);
export const POST = withRoute("api /api/webhooks POST", handlePOST);
