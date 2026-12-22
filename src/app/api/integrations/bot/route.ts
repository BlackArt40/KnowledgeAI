import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import {
  createBotBinding,
  listBotBindings,
  auditBot,
} from "@/lib/integrations/bots";
import { CreateBotRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiForbidden, apiNotFound } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// Versioned public API: chat-bot integrations.
//   GET  /api/integrations/bot          - list bindings (workspace-scoped)
//   POST /api/integrations/bot          - create a binding {name, platform, kbId}
// The callback endpoint lives at /api/integrations/bot/m/<token> (the
// token is the credential; created once, stored hashed).

async function handleGET(req: Request) {
  const auth = await authorize(req, { allowApiKey: true });
  if (auth.error) return auth.error;
  const u = auth.user;
  const bots = listBotBindings(u.workspaceId).map(({ tokenHash: _t, ...rest }) => rest);
  return NextResponse.json({ bots });
}

async function handlePOST(req: Request) {
  // Creating a bot mints a long-lived callback token - same privilege
  // level as webhook management. Require the write scope + a non-viewer role.
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "kb:write",
    minRole: "editor",
  });
  if (auth.error) return auth.error;
  const u = auth.user;

  const parsed = await parseBody(req, CreateBotRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const platform = body.platform;

  const kb = getKb(body.kbId);
  if (!kb) return apiNotFound("知识库不存在");
  if (!canAccessKb(u, kb)) {
    return apiForbidden("无权使用该知识库");
  }

  const created = await createBotBinding({
    user: u,
    name: body.name ?? `${platform} 机器人`,
    platform,
    kbId: kb.id,
    kbName: kb.name,
  });
  if (!created) return apiBadRequest("创建失败");

  auditBot(u.id, u.name, "bot.create", created.binding.id, `platform=${platform} kb=${kb.id}`);
  return NextResponse.json({ bot: { ...created.binding, token: created.token } }, { status: 201 });
}

export const GET = withRoute("api /api/integrations/bot GET", handleGET);
export const POST = withRoute("api /api/integrations/bot POST", handlePOST);
