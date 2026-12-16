import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import {
  getBotBinding,
  updateBotBinding,
  deleteBotBinding,
  auditBot,
} from "@/lib/integrations/bots";
import { withApiTrace } from "@/lib/obs/trace";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import { UpdateBotRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// PATCH /api/integrations/bot/[id] - rename / enable-disable a binding
async function handlePATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  // A bot binding is a tenant credential-ish resource: API keys need the write
  // scope AND the caller must be owner/admin (a viewer JWT bypasses the scope
  // check, so the role gate is separate).
  const scope = await requireApiKeyScope(req, "kb:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!["owner", "admin"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }
  const { id } = await ctx.params;

  const bot = getBotBinding(id);
  if (!bot || bot.workspaceId !== u.workspaceId) {
    return NextResponse.json({ error: "机器人不存在" }, { status: 404 });
  }
  const parsed = await parseBody(req, UpdateBotRequest);
  if (!parsed.ok) return parsed.response;
  const updated = updateBotBinding(id, parsed.data);
  if (!updated) return NextResponse.json({ error: "更新失败" }, { status: 400 });
  auditBot(u.id, u.name, "bot.update", id, `active=${updated.active}`);
  const { tokenHash: _t, ...rest } = updated;
  return NextResponse.json({ bot: rest });
}

// DELETE /api/integrations/bot/[id]
async function handleDELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const scope = await requireApiKeyScope(req, "kb:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!["owner", "admin"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }
  const { id } = await ctx.params;

  const bot = getBotBinding(id);
  if (!bot || bot.workspaceId !== u.workspaceId) {
    return NextResponse.json({ error: "机器人不存在" }, { status: 404 });
  }
  deleteBotBinding(id);
  auditBot(u.id, u.name, "bot.delete", id, "");
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/integrations/bot PATCH", () => handlePATCH(req, ctx));
}
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/integrations/bot DELETE", () => handleDELETE(req, ctx));
}
