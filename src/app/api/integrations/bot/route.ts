import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import {
  createBotBinding,
  listBotBindings,
  auditBot,
} from "@/lib/integrations/bots";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import { withApiTrace } from "@/lib/obs/trace";
import { CreateBotRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// Versioned public API (P7-2): chat-bot integrations.
//   GET  /api/integrations/bot          - list bindings (workspace-scoped)
//   POST /api/integrations/bot          - create a binding {name, platform, kbId}
// The callback endpoint lives at /api/integrations/bot/m/<token> (the
// token is the credential; created once, stored hashed).

async function handleGET(req: Request) {
  // 第 0 批止血：绑定的读取也要 scope —— 否则一把只有 chat:read 的 key
  // 就能列出租户内所有机器人的平台/知识库/调用量（名单即攻击面）。
  const scope = await requireApiKeyScope(req, "kb:read");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const bots = listBotBindings(u.workspaceId).map(({ tokenHash: _t, ...rest }) => rest);
  return NextResponse.json({ bots });
}

async function handlePOST(req: Request) {
  // P2: creating a bot mints a long-lived callback token - same privilege
  // level as webhook management. Require the write scope + a non-viewer role.
  const scope = await requireApiKeyScope(req, "kb:write");
  if (scope.error) return scope.error;
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!["owner", "admin", "editor"].includes(u.role)) {
    return NextResponse.json({ error: "权限不足" }, { status: 403 });
  }

  const parsed = await parseBody(req, CreateBotRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const platform = body.platform;

  const kb = getKb(body.kbId);
  if (!kb) return NextResponse.json({ error: "知识库不存在" }, { status: 404 });
  if (!canAccessKb(u, kb)) {
    return NextResponse.json({ error: "无权使用该知识库" }, { status: 403 });
  }

  const created = await createBotBinding({
    user: u,
    name: body.name ?? `${platform} 机器人`,
    platform,
    kbId: kb.id,
    kbName: kb.name,
  });
  if (!created) return NextResponse.json({ error: "创建失败" }, { status: 400 });

  auditBot(u.id, u.name, "bot.create", created.binding.id, `platform=${platform} kb=${kb.id}`);
  return NextResponse.json({ bot: { ...created.binding, token: created.token } }, { status: 201 });
}

export async function GET(req: Request) {
  return withApiTrace(req, "api /api/integrations/bot GET", () => handleGET(req));
}
export async function POST(req: Request) {
  return withApiTrace(req, "api /api/integrations/bot POST", () => handlePOST(req));
}
