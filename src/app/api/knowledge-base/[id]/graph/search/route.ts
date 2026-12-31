import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { loadKb } from "@/lib/kb/route-access";
import { searchEntities } from "@/lib/knowledge-graph/store";

export const dynamic = "force-dynamic";

// GET /api/knowledge-base/[id]/graph/search?q= - entity search within the KB
// graph (used by the GraphRAG debug panel + graph page search box).
// canAccessKb-gated + KB-tier rate limited (mirrors the sibling /graph route).
async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const r = await loadKb(req, id);
  if (!r.ok) return r.error;
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return NextResponse.json({ entities: searchEntities(id, q) });
}

export const GET = withRoute("GET /api/knowledge-base/[id]/graph/search", handleGET);
