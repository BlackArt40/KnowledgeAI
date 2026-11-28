import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import {
  getWebhookSubscription,
  updateWebhookSubscription,
  deleteWebhookSubscription,
  isValidWebhookUrl,
  listDeliveryRecords,
  auditWebhook,
} from "@/lib/webhooks/store";
import { resolveSafeUrl } from "@/lib/security/ssrf";
import { withApiTrace } from "@/lib/obs/trace";
import { UpdateWebhookRequest } from "@kai/shared/contracts/webhooks";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// PATCH /api/webhooks/[id] - update name/url/secret/events/active
async function handlePATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }
  const { id } = await ctx.params;

  const sub = getWebhookSubscription(id);
  if (!sub || sub.workspaceId !== u.workspaceId) {
    return NextResponse.json({ error: "Webhook 不存在" }, { status: 404 });
  }

  const parsed = await parseBody(req, UpdateWebhookRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (body.url !== undefined && !isValidWebhookUrl(body.url)) {
    return NextResponse.json({ error: "Webhook 地址必须是 http/https URL" }, { status: 400 });
  }
  // P1-4 / F6: SSRF - a subscription URL must never point at internal targets.
  // No caller-side opt-out: the dev-only relaxation lives inside resolveSafeUrl.
  if (body.url !== undefined) {
    try {
      await resolveSafeUrl(body.url);
    } catch {
      return NextResponse.json({ error: "Webhook 地址禁止指向内网/回环地址" }, { status: 400 });
    }
  }

  const updated = updateWebhookSubscription(id, body);
  if (!updated) return NextResponse.json({ error: "更新失败" }, { status: 400 });
  auditWebhook(u.id, u.name, "webhook.update", id, `active=${updated.active}`);
  return NextResponse.json({ webhook: updated });
}

// DELETE /api/webhooks/[id]
async function handleDELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }
  const { id } = await ctx.params;

  const sub = getWebhookSubscription(id);
  if (!sub || sub.workspaceId !== u.workspaceId) {
    return NextResponse.json({ error: "Webhook 不存在" }, { status: 404 });
  }
  deleteWebhookSubscription(id);
  auditWebhook(u.id, u.name, "webhook.delete", id, "");
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/webhooks PATCH", () => handlePATCH(req, ctx));
}
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/webhooks DELETE", () => handleDELETE(req, ctx));
}

// GET /api/webhooks/[id] - one subscription + its delivery history
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/webhooks GET", async () => {
    const scope = await requireApiKeyScope(req, "webhooks:write");
    if (scope.error) return scope.error;
    const u = await getRequestUser(req, { allowApiKey: true });
    if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }
    const { id } = await ctx.params;
    const sub = getWebhookSubscription(id);
    if (!sub || sub.workspaceId !== u.workspaceId) {
      return NextResponse.json({ error: "Webhook 不存在" }, { status: 404 });
    }
    return NextResponse.json({ webhook: sub, deliveries: listDeliveryRecords(u.workspaceId, id, 30) });
  });
}
