import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import { resolveSafeUrl } from "@/lib/security/ssrf";
import {
  createWebhookSubscription,
  listWebhookSubscriptions,
  listDeliveryRecords,
  isValidWebhookUrl,
  auditWebhook,
} from "@/lib/webhooks/store";
import { withApiTrace } from "@/lib/obs/trace";
import { CreateWebhookRequest } from "@kai/shared/contracts/webhooks";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// Versioned public API (P7-1): webhook subscription management.
// Authenticated via JWT session or API key. API-key callers MUST carry the
// `webhooks:write` scope (JWT sessions pass - they already hold full
// privileges). NOTE: a subscription URL is a credential-ish endpoint -
// creating/updating it is audited (webhook.create / webhook.delete).

async function handleGET(req: Request) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }
  const subs = listWebhookSubscriptions(u.workspaceId);
  return NextResponse.json({
    webhooks: subs,
    // deliveries are tenant-scoped - never list across workspaces
    deliveries: listDeliveryRecords(u.workspaceId, undefined, 30),
  });
}

async function handlePOST(req: Request) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }

  const parsed = await parseBody(req, CreateWebhookRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!isValidWebhookUrl(body.url)) {
    return NextResponse.json({ error: "Webhook 地址必须是 http/https URL" }, { status: 400 });
  }
  // P1-4 / F6: reject private / loopback / link-local targets (SSRF via webhook
  // delivery - the server would POST to an internal service on every event).
  // The dev-only relaxation for the 127.0.0.1 acceptance receiver lives inside
  // `resolveSafeUrl` (SSRF_ALLOW_PRIVATE_HOSTS, never in production) - this
  // business path deliberately has no "skip the check" argument.
  try {
    await resolveSafeUrl(body.url);
  } catch {
    return NextResponse.json({ error: "Webhook 地址禁止指向内网/回环地址" }, { status: 400 });
  }

  const sub = createWebhookSubscription({
    userId: u.id,
    workspaceId: u.workspaceId,
    name: body.name ?? "未命名",
    url: body.url,
    secret: body.secret,
    events: body.events,
  });
  if (!sub) return NextResponse.json({ error: "创建失败" }, { status: 400 });

  auditWebhook(u.id, u.name, "webhook.create", sub.id, `events=${sub.events.join(",")} url=${sub.url}`);
  return NextResponse.json({ webhook: sub }, { status: 201 });
}

export async function GET(req: Request) {
  return withApiTrace(req, "api /api/webhooks GET", () => handleGET(req));
}
export async function POST(req: Request) {
  return withApiTrace(req, "api /api/webhooks POST", () => handlePOST(req));
}
