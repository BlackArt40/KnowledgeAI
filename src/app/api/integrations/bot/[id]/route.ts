import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import {
  getBotBinding,
  updateBotBinding,
  deleteBotBinding,
  auditBot,
} from "@/lib/integrations/bots";
import { withApiTrace } from "@/lib/obs/trace";
import { UpdateBotRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiForbidden, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// PATCH /api/integrations/bot/[id] - rename / enable-disable a binding
async function handlePATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "kb:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return apiUnauthorized();
  // 与 POST /api/integrations/bot 同口径：viewer（及只读 scope 的 key）不能管理机器人。
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return apiForbidden();
  }
  const { id } = await ctx.params;

  const bot = getBotBinding(id);
  if (!bot || bot.workspaceId !== u.workspaceId) {
    return apiNotFound("机器人不存在");
  }
  const parsed = await parseBody(req, UpdateBotRequest);
  if (!parsed.ok) return parsed.response;
  const updated = updateBotBinding(id, parsed.data);
  if (!updated) return apiBadRequest("更新失败");
  auditBot(u.id, u.name, "bot.update", id, `active=${updated.active}`);
  const { tokenHash: _t, ...rest } = updated;
  return NextResponse.json({ bot: rest });
}

// DELETE /api/integrations/bot/[id]
async function handleDELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "kb:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return apiUnauthorized();
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return apiForbidden();
  }
  const { id } = await ctx.params;

  const bot = getBotBinding(id);
  if (!bot || bot.workspaceId !== u.workspaceId) {
    return apiNotFound("机器人不存在");
  }
  try {
    await deleteBotBinding(id);
  } catch {
    // P1-2：DB 删除失败时绑定仍在，返回 5xx 可重试。
    return apiInternalError("删除失败，请稍后重试");
  }
  auditBot(u.id, u.name, "bot.delete", id, "");
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/integrations/bot PATCH", () => handlePATCH(req, ctx));
}
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/integrations/bot DELETE", () => handleDELETE(req, ctx));
}
