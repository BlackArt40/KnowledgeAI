import { withRoute } from "@/lib/http/route";
import { checkReadiness, alertOnReadiness, readinessState } from "@/lib/health/readiness";
import { rateLimitDegradation } from "@/lib/rate-limit";
import { jtiStoreDegradation } from "@/lib/auth/jti-shared";
import { queueBackpressureSnapshot } from "@/lib/queue";
import { getRequestUser } from "@/lib/auth/guard";
import { atLeastRole } from "@/lib/auth/policy";
import { dbRetrySnapshot } from "@/lib/db/retry";
import { getHydrationSnapshot, startBackgroundHydration } from "@/lib/db/hydrate";

export const dynamic = "force-dynamic";

// GET /api/health/ready - readiness probe.
// Runs DB / Redis / LLM connectivity checks in parallel and reports the
// aggregate: 200 "ok" when nothing is degraded (unconfigured deps in demo
// mode count as "skipped", which is a valid running state); 503 "degraded"
// when any configured dependency is unreachable. Drives the alert state
// machine (ok->degraded / recovery notifications, 10-min re-alert dedupe).
//
// Also reports the rate limiter's own view of Redis. The `redis` check
// above can pass while individual EVALs fail, in which case the limiter has
// silently fallen back to per-instance memory buckets - `rateLimitDegraded`
// makes that observable. It is additive (does NOT flip the aggregate status),
// so a degraded limiter is visible without taking the pod out of rotation.
//
// Same additive contract for the shared jti revocation store
// (`revocationDegraded`) - while degraded to the per-instance Map a session
// revoked on another instance is not enforced everywhere.
//
// `queueBackpressured` flips when any queue's backlog (waiting +
// delayed) is at QUEUE_MAX_DEPTH - new jobs are being rejected, so alert on
// this before producers start erroring.
async function handleGET(req: Request) {
  const checks = await checkReadiness();
  alertOnReadiness(checks);
  // Anonymous probes get status/latency only. `detail` can contain
  // internal hostnames and driver errors; expose it to owner/admin only.
  const verbose = new URL(req.url).searchParams.get("verbose") === "1";
  const u = verbose ? await getRequestUser(req) : null;
  const canSeeDetail = u !== null && atLeastRole(u.role, "admin");
  const safeChecks = canSeeDetail
    ? checks
    : checks.map((c) => ({ name: c.name, status: c.status, latencyMs: c.latencyMs }));
  // P1-2: DB mode is not ready until in-memory hydration completes (status
  // === "ready"); `failed` also returns 503 until HYDRATE_RETRY_BACKOFF_MS
  // elapses and a background retry succeeds. Nudge prewarm non-blockingly.
  const hs = getHydrationSnapshot();
  if (hs.required && !hs.ready) startBackgroundHydration();
  const hydration = {
    state: hs.state,
    ready: hs.ready,
    required: hs.required,
    attempt: hs.attempt,
    durationMs: hs.durationMs,
    retryAfterMs: hs.retryAfterMs,
    counts: hs.counts,
    // lastError may include internal hostnames/driver errors — admin only.
    ...(canSeeDetail && hs.lastError ? { lastError: hs.lastError } : {}),
  };
  const degraded = [
    ...checks.filter((c) => c.status === "degraded").map((c) => c.name),
    ...(hs.ready ? [] : ["hydration"]),
  ];
  const s = readinessState();
  const rateLimit = rateLimitDegradation();
  const revocation = jtiStoreDegradation();
  const queue = await queueBackpressureSnapshot();
  const dbRetries = dbRetrySnapshot();
  const httpStatus = degraded.length > 0 ? 503 : 200;
  return Response.json(
    {
      status: httpStatus === 200 ? "ok" : "degraded",
      checks: safeChecks,
      degraded,
      degradedSince: degraded.length > 0 ? s.degradedSince : null,
      hydration,
      rateLimit,
      rateLimitDegraded: rateLimit.degraded,
      revocation,
      revocationDegraded: revocation.degraded,
      queue,
      queueBackpressured: queue.backpressured,
      dbRetries,
      ts: Date.now(),
    },
    {
      status: httpStatus,
      ...(hs.ready
        ? {}
        : { headers: { "Retry-After": String(Math.max(1, Math.ceil((hs.retryAfterMs || 2000) / 1000))) } }),
    }
  );
}
export const GET = withRoute("api /api/health/ready", handleGET);
