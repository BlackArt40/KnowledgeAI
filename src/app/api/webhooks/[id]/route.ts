import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import {
  getWebhookSubscription,
  updateWebhookSubscription,
  deleteWebhookSubscription,
  isValidWebhookUrl,
  listDeliveryRecords,
  auditWebhook,
} from "@/lib/webhooks/store";
import { resolveSafeUrl } from "@/lib/security/ssrf";
import { withRoute } from "@/lib/http/route";
import { UpdateWebhookRequest } from "@kai/shared/contracts/webhooks";
import { apiBadRequest, apiInternalError, apiNotFound } from "@/lib/http/errors";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// PATCH /api/webhooks/[id] - update name/url/secret/events/active
async function handlePATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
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

  const parsed = await parseBody(req, UpdateWebhookRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (body.url !== undefined && !isValidWebhookUrl(body.url)) {
    return apiBadRequest("Webhook 地址必须是 http/https URL");
  }
  // SSRF - a subscription URL must never point at internal targets.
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
  try {
    await deleteWebhookSubscription(id);
  } catch {
    // DB 删除失败时订阅仍在，返回 5xx 可重试。
    return apiInternalError("删除失败，请稍后重试");
  }
  auditWebhook(u.id, u.name, "webhook.delete", id, "");
  return NextResponse.json({ ok: true });
}

// GET /api/webhooks/[id] - one subscription + its delivery history
async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }) {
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
  return NextResponse.json({ webhook: sub, deliveries: listDeliveryRecords(u.workspaceId, id, 30) });
}

export const PATCH = withRoute("PATCH /api/webhooks/[id]", handlePATCH);
export const DELETE = withRoute("DELETE /api/webhooks/[id]", handleDELETE);
export const GET = withRoute("GET /api/webhooks/[id]", handleGET);
