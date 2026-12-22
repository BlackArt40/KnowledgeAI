import { withRoute } from "@/lib/http/route";
// Confluence sync - import a space's pages into a knowledge base.
// POST /api/integrations/sync/confluence  { kbId, spaceKey }
// Auth: login session or API key with kb:write. Requires CONFLUENCE_BASE_URL
// + CONFLUENCE_EMAIL + CONFLUENCE_TOKEN env.
import { NextResponse } from "next/server";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { authorize } from "@/lib/auth/guard";
import { syncConfluenceToKb } from "@/lib/integrations/sync";
import { isConfluenceConfigured } from "@/lib/integrations/sync/confluence";
import { ConfluenceSyncRequest } from "@kai/shared/contracts/integrations";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiError, apiForbidden, apiNotFound } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

async function handlePOST(req: Request) {
  const auth = await authorize(req, { allowApiKey: true, apiKeyScope: "kb:write" });
  if (auth.error) return auth.error;
  const u = auth.user;

  const parsed = await parseBody(req, ConfluenceSyncRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!isConfluenceConfigured()) {
    return apiBadRequest("未配置 Confluence（CONFLUENCE_BASE_URL / EMAIL / TOKEN）");
  }

  const kb = getKb(body.kbId ?? "");
  if (!kb) return apiNotFound("知识库不存在");
  if (!canAccessKb(u, kb, "edit")) {
    return apiForbidden("无编辑权限");
  }

  try {
    const result = await syncConfluenceToKb(u, kb, { spaceKey: body.spaceKey });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "同步失败";
    return apiError(502, "upstream_error", message);
  }
}

export const POST = withRoute("api /api/integrations/sync/confluence POST", handlePOST);
