import { NextResponse } from "next/server";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { searchEntities } from "@/lib/kg/store";
import { kbRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { withApiTrace } from "@/lib/obs/trace";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/knowledge-base/[id]/graph/search?q= - entity search within the KB
// graph (used by the GraphRAG debug panel + graph page search box).
// canAccessKb-gated + KB-tier rate limited (mirrors the sibling /graph route).
async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await ctx.params;

  const kb = getKb(id);
  if (!kb) return apiNotFound("知识库不存在");
  if (kb.workspaceId !== u.workspaceId || !canAccessKb(u, kb)) {
    return apiForbidden("无权访问该知识库");
  }
  const rl = await kbRateLimit(id);
  if (!rl.allowed) return rateLimitResponse(rl, "kb");
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return NextResponse.json({ entities: searchEntities(id, q) });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/knowledge-base/graph/search", () => handleGET(req, ctx));
}
