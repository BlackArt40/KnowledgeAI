import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import {
  getBotBinding,
  updateBotBinding,
  deleteBotBinding,
  auditBot,
} from "@/lib/integrations/bots";
import { UpdateBotRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiInternalError, apiNotFound } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// PATCH /api/integrations/bot/[id] - rename / enable-disable a binding
async function handlePATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "kb:write",
    minRole: "editor",
  });
  if (auth.error) return auth.error;
  const u = auth.user;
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
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "kb:write",
    minRole: "editor",
  });
  if (auth.error) return auth.error;
  const u = auth.user;
  const { id } = await ctx.params;

  const bot = getBotBinding(id);
  if (!bot || bot.workspaceId !== u.workspaceId) {
    return apiNotFound("机器人不存在");
  }
  try {
    await deleteBotBinding(id);
  } catch {
    // DB 删除失败时绑定仍在，返回 5xx 可重试。
    return apiInternalError("删除失败，请稍后重试");
  }
  auditBot(u.id, u.name, "bot.delete", id, "");
  return NextResponse.json({ ok: true });
}

export const PATCH = withRoute("api /api/integrations/bot PATCH", handlePATCH);
export const DELETE = withRoute("api /api/integrations/bot DELETE", handleDELETE);
