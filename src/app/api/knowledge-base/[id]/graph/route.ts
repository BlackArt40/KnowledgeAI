import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { loadKb } from "@/lib/kb/route-access";
import { getGraph } from "@/lib/knowledge-graph/store";

export const dynamic = "force-dynamic";

// GET /api/knowledge-base/[id]/graph - the KB's knowledge graph
// (entities + relations) for the graph visualization. Workspace-isolated,
// canAccessKb-gated, KB-tier rate limited (mirrors /api/knowledge-base/[id]).
async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const r = await loadKb(req, id);
  if (!r.ok) return r.error;
  const kb = r.kb;

  const graph = getGraph(id);
  return NextResponse.json({
    kb: { id: kb.id, name: kb.name },
    nodes: graph.entities.map((e) => ({
      id: e.id,
      label: e.label,
      type: e.type,
      mentions: e.mentions,
      docCount: e.docIds.length,
    })),
    edges: graph.relations.map((r) => ({
      id: r.id,
      source: r.source,
      target: r.target,
      type: r.type,
      weight: r.weight,
    })),
  });
}

export const GET = withRoute("GET /api/knowledge-base/[id]/graph", handleGET);
