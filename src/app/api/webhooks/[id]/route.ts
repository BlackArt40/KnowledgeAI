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
import { apiBadRequest, apiForbidden, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// PATCH /api/webhooks/[id] - update name/url/secret/events/active
async function handlePATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return apiUnauthorized();
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return apiForbidden();
  }
  const { id } = await ctx.params;

  const sub = getWebhookSubscription(id);
  if (!sub || sub.workspaceId !== u.workspaceId) {
    return apiNotFound("Webhook 不存在");
  }

  const parsed = await parseBody(req, UpdateWebhookRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (body.url !== undefined && !isValidWebhookUrl(body.url)) {
    return apiBadRequest("Webhook 地址必须是 http/https URL");
  }
  // P1-4 / F6: SSRF - a subscription URL must never point at internal targets.
  // No caller-side opt-out: the dev-only relaxation lives inside resolveSafeUrl.
  if (body.url !== undefined) {
    try {
      await resolveSafeUrl(body.url);
    } catch {
      return apiBadRequest("Webhook 地址禁止指向内网/回环地址");
    }
  }

  const updated = updateWebhookSubscription(id, body);
  if (!updated) return apiBadRequest("更新失败");
  auditWebhook(u.id, u.name, "webhook.update", id, `active=${updated.active}`);
  return NextResponse.json({ webhook: updated });
}

// DELETE /api/webhooks/[id]
async function handleDELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "webhooks:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return apiUnauthorized();
  // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
  // bypass requireApiKeyScope and were previously let through unchecked.
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return apiForbidden();
  }
  const { id } = await ctx.params;

  const sub = getWebhookSubscription(id);
  if (!sub || sub.workspaceId !== u.workspaceId) {
    return apiNotFound("Webhook 不存在");
  }
  try {
    await deleteWebhookSubscription(id);
  } catch {
    // P1-2：DB 删除失败时订阅仍在，返回 5xx 可重试。
    return apiInternalError("删除失败，请稍后重试");
  }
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
    if (!u) return apiUnauthorized();
    // P1-8: VIEWER must not manage webhook subscriptions - JWT sessions
    // bypass requireApiKeyScope and were previously let through unchecked.
    if (!["owner", "admin", "editor"].includes(u.role)) {
      return apiForbidden();
    }
    const { id } = await ctx.params;
    const sub = getWebhookSubscription(id);
    if (!sub || sub.workspaceId !== u.workspaceId) {
      return apiNotFound("Webhook 不存在");
    }
    return NextResponse.json({ webhook: sub, deliveries: listDeliveryRecords(u.workspaceId, id, 30) });
  });
}
