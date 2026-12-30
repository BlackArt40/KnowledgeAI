import { authorize } from "@/lib/auth/guard";
import { getMetricsSnapshot } from "@/lib/observability/metrics";
import { listErrors } from "@/lib/observability/errors";
import { listTraces } from "@/lib/observability/trace";
import { getQueueStats } from "@/lib/queue";
import { getStoreFootprint } from "@/lib/db/footprint";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// GET /api/admin/monitoring - observability dashboard aggregate.
// Single endpoint: request SLIs (QPS/error rate/latency percentiles),
// RAG / LLM (tokens + cost by model) / doc / agent dimensions, a backend-
// neutral queue snapshot, plus the recent traces and errors for the lists.
export const GET = withRoute("GET /api/admin/monitoring", handleGET);
async function handleGET(req: Request) {
  const guard = await authorize(req, { platform: true, minRole: "admin" });
  if (guard.error) return guard.error;

  const metrics = getMetricsSnapshot();
  const queue = await getQueueStats();
  return Response.json({
    ...metrics,
    // ADR-0001 量化：水合耗时/行数（metrics.memory）+ 当前各 store 规模。
    memory: { ...metrics.memory, stores: getStoreFootprint() },
    queue,
    traces: listTraces(10),
    errors: listErrors(10),
  });
}
