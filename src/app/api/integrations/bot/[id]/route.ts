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
  // 第 0 批止血：改绑定等同改写知识库的对外入口（创建处已按 kb:write 闸门
  // 校验），这里此前完全没有 scope 校验——一把只带 kb:read 的 key 也能改名/
  // 停用别人的机器人。JWT 会话不受影响（由路由自身 RBAC 兜底）。
  // 第 1 批：绑定是租户级凭据资源，API key 需要写 scope，且调用者必须是
  // owner/admin（viewer 的 JWT 会绕过 scope 校验，所以角色闸门单独设置）。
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
  // 同上：删除绑定同样是 kb:write 级别的变更，且限定 owner/admin。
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
