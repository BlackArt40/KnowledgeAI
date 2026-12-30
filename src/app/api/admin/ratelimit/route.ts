import { authorize } from "@/lib/auth/guard";
import {
  getRateLimitLimits,
  isDistributedRateLimit,
  rateLimitStats,
} from "@/lib/rate-limit";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// GET /api/admin/ratelimit - rate-limit dashboard data
export const GET = withRoute("GET /api/admin/ratelimit", handleGET);
async function handleGET(req: Request) {
  const guard = await authorize(req, { platform: true, minRole: "admin" });
  if (guard.error) return guard.error;

  const { live, recent } = rateLimitStats();
  return Response.json({
    mode: isDistributedRateLimit() ? "redis" : "memory",
    limits: getRateLimitLimits(),
    live,
    recent,
  });
}
