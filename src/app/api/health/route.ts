import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// GET /api/health - liveness probe.
// Answers 200 as long as the process is alive - dependency connectivity is
// NOT part of liveness (that is /api/health/ready). Used by Docker/K8s
// livenessProbe and the container HEALTHCHECK. Public + short-circuited in
// src/proxy.ts (isHealthProbePath) before hydration/rate limiting, so frequent
// probing is never blocked by DB readiness or throttled.
export const GET = withRoute("api /api/health", () =>
  Response.json({
    status: "ok",
    version: process.env.npm_package_version || "0.1.0",
    uptimeMs: Math.round(process.uptime() * 1000),
    ts: Date.now(),
  })
);
