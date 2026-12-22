import { withRoute } from "@/lib/http/route";
// Notion sync - import a database's pages into a knowledge base.
// POST /api/integrations/sync/notion  { kbId, databaseId, token? }
// Auth: login session or API key with kb:write. Token resolution: body
// token wins, else NOTION_TOKEN env. 400 when neither is configured.
import { NextResponse } from "next/server";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { authorize } from "@/lib/auth/guard";
import { syncNotionToKb } from "@/lib/integrations/sync";
import { isNotionConfigured } from "@/lib/integrations/sync/notion";
import { NotionSyncRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiError, apiForbidden, apiNotFound } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

async function handlePOST(req: Request) {
  const auth = await authorize(req, { allowApiKey: true, apiKeyScope: "kb:write" });
  if (auth.error) return auth.error;
  const u = auth.user;

  const parsed = await parseBody(req, NotionSyncRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!isNotionConfigured() && !body.token?.trim()) {
    return apiBadRequest("未配置 Notion Token（NOTION_TOKEN 或请求体 token）");
  }

  const kb = getKb(body.kbId ?? "");
  if (!kb) return apiNotFound("知识库不存在");
  if (!canAccessKb(u, kb, "edit")) {
    return apiForbidden("无编辑权限");
  }

  try {
    const result = await syncNotionToKb(u, kb, { databaseId: body.databaseId, token: body.token });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "同步失败";
    return apiError(502, "upstream_error", message);
  }
}

export const POST = withRoute("api /api/integrations/sync/notion POST", handlePOST);
