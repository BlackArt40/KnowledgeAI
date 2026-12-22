import { withRoute } from "@/lib/http/route";
import { checkDb } from "@/lib/health/readiness";

export const dynamic = "force-dynamic";

// GET /api/health/db - database connectivity check.
// 200 when the DB answers SELECT 1 (or is unconfigured demo mode);
// 503 when DATABASE_URL is set but the connection fails.
async function handleGET() {
  const check = await checkDb();
  return Response.json(
    { status: check.status === "ok" ? "ok" : "error", check, ts: Date.now() },
    { status: check.status === "degraded" ? 503 : 200 }
  );
}
export const GET = withRoute("api /api/health/db", handleGET);
