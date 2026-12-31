import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getHydrationSnapshot, startBackgroundHydration } from "@/lib/db/hydrate";
import { apiError } from "@/lib/http/errors";
import { rateLimit, getRateLimitLimits } from "@/lib/rate-limit";
import { validateApiKey } from "@/lib/api-keys/store";
import { verifyToken } from "@/lib/auth/session";
import { startCleanupTimer } from "@/lib/storage/cleanup";
import { logEdge } from "@/lib/observability/log-edge";
import { corsHeaders } from "@/lib/security/cors";
import { clientIpFromHeaders } from "@/lib/security/client-ip";
import { readCookie } from "@/lib/http/cookies";
import { isHealthProbePath, isRateLimitExempt, resolveTraceId } from "@/lib/http/proxy-rules";

// ---------------------------------------------------------------------------
// Rate Limiting Proxy
//
// Runtime: Next.js 16 Proxy ALWAYS runs on the Node.js runtime (Next rejects
// route segment config such as `export const runtime` in a Proxy file; see
// next/dist/build/analysis/get-page-static-info). It is NOT an Edge isolate,
// so the Node-only imports below (pino log, globalThis stores) are supported;
// keep this comment in sync with src/lib/rate-limit.ts.
//
// Protects /api/* routes from abuse. Uses distributed rate limiter:
//   - REDIS_URL set    -> Redis sliding window (multi-instance)
//   - REDIS_URL absent -> in-memory sliding window (single-instance, demo)
//
// Tiered rate limiting - one dimension per request:
//   - anonymous (no/invalid credentials)  -> ip:<ip>       @ anon limit
//   - authenticated (JWT cookie/Bearer)   -> user:<userId> @ base limit
//   - API key (Bearer kai_sk_...)         -> apikey:<keyId> @ key limit
//   - per-KB tier is applied in route handlers (kbId lives in body/path,
//     which the proxy can't see) - see /api/chat and /api/knowledge-base/[id].
//
// Skipped for SSE streams, webhooks, and frequently-polled endpoints.
// ---------------------------------------------------------------------------

// 免限流规则在 src/lib/http/proxy-rules.ts：精确路径 / 边界安全前缀 + 方法过滤。
// 不要用 startsWith 前缀放行整棵子树——写接口会被一起绕过。
// 健康探针（/api/health*）在 hydrate / 限流之前短路（见下文）。

interface Tier {
  key: string;
  limit: number;
  dimension: string;
}

// Resolve the rate-limit tier for a request. JWT verification is pure
// Web Crypto (no store dependency); API key lookup may miss before the
// first hydration, in which case the request is treated as anonymous.
async function tierOf(req: NextRequest): Promise<Tier> {
  const limits = getRateLimitLimits();
  // Leftmost XFF is client-controlled; trust the nearest proxy's hop.
  const ip = clientIpFromHeaders(req.headers);

  const cookieToken = readCookie(req.headers.get("cookie"), "kai-token");
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (bearerToken && bearerToken.startsWith("kai_sk_")) {
    const apiKey = validateApiKey(bearerToken);
    if (apiKey) return { key: `apikey:${apiKey.id}`, limit: limits.key, dimension: "apikey" };
  }

  const token = cookieToken || bearerToken;
  if (token) {
    // verifyToken rejects tokens with a `purpose` field (2FA pre-auth tokens).
    const payload = await verifyToken(token);
    if (payload) return { key: `user:${payload.id}`, limit: limits.base, dimension: "user" };
    // Expired/invalid token -> fall through to anonymous (routes return 401).
  }

  return { key: `ip:${ip}`, limit: limits.anon, dimension: "ip" };
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Trace id - propagate an incoming one or mint a fresh id, and make it
  // visible to the downstream route (request headers) + the client (response
  // header). Route-level `withApiTrace` records the spans + SLIs under it.
  // Only a well-formed client id is reused (8-64 chars [A-Za-z0-9._-]);
  // anything else is regenerated so clients cannot inject arbitrary strings
  // into structured logs / forge trace ids.
  const traceId = resolveTraceId(req.headers.get("x-trace-id"), () => crypto.randomUUID());
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-trace-id", traceId);

  const base = { "x-trace-id": traceId };
  const origin = req.headers.get("origin");

  // CORS for the public API surface. The public API authenticates
  // with headers (Bearer kai_sk_... / JWT), so it can be called cross-origin by
  // the embedded widget. Browser sessions additionally
  // carry the httpOnly kai-token cookie (see the tier resolution above). Handle
  // preflight + attach headers to the (possibly modified) response below.
  // Instead of echoing any Origin (cache-poisoning risk via a CDN),
  // only reflect Origins on an explicit allowlist (CORS_ALLOWED_ORIGINS).
  // With the allowlist unset, reflection is a dev/demo convenience only -
  // a production process with no allowlist now sends NO
  // Access-Control-Allow-Origin at all. Vary: Origin is always sent so caches
  // key by it (see corsHeaders).
  if (origin && req.method === "OPTIONS") {
    return new NextResponse(null, {
      status: 204,
      headers: corsHeaders(origin),
    });
  }

  const withCors = origin ? { ...base, ...corsHeaders(origin) } : base;

  // Health probes short-circuit BEFORE the cleanup
  // timer, DB hydration and rate limiting. /api/health promises 200 "as long
  // as the process is alive" - awaiting hydration here let a slow/unreachable
  // DB stall liveness probes and trigger restart loops. Readiness / db checks
  // probe their dependencies directly and must not wait for the in-memory
  // snapshot either.
  if (isHealthProbePath(pathname)) {
    return NextResponse.next({ request: { headers: requestHeaders }, headers: withCors });
  }

  // Start periodic cleanup timer (idempotent, auto-starts on first request)
  startCleanupTimer();

  // P1-2: hydration is never awaited on the request critical path.
  // DB mode kicks non-blocking background prewarm (single-flight) and fails
  // closed with 503 + Retry-After until status === "ready", so requests never
  // read half-hydrated stores. Rate-limit exemptions below do NOT bypass this;
  // demo mode (`!required`) is always ready and never gated.
  const hydration = getHydrationSnapshot();
  if (!hydration.ready) {
    startBackgroundHydration();
    const retryAfter = hydration.retryAfterMs > 0
      ? Math.max(1, Math.ceil(hydration.retryAfterMs / 1000))
      : 2;
    const res = apiError(503, "service_unavailable", "服务正在初始化数据，请稍后重试", {
      retryAfter,
      hydration: hydration.state,
    });
    res.headers.set("Retry-After", String(retryAfter));
    res.headers.set("x-trace-id", traceId);
    if (origin) {
      for (const [k, v] of Object.entries(corsHeaders(origin))) res.headers.set(k, v);
    }
    return res;
  }

  // config.matcher limits this proxy to /api/* only.

  // Rate-limit exemptions live in @/lib/http/proxy-rules (exact paths /
  // boundary-safe prefixes + method filters; /events suffix for SSE streams,
  // which enforce their own tier in-route). Never widen this to prefix match
  // on whole subtrees: write endpoints must stay rate-limited.
  if (isRateLimitExempt(pathname, req.method)) {
    return NextResponse.next({ request: { headers: requestHeaders }, headers: withCors });
  }

  const tier = await tierOf(req);
  const result = await rateLimit(tier.key, tier.limit);

  // One structured request line per rate-limited API call (lightweight
  // JSON over console via log-edge.ts; Proxy runs on Node.js runtime - the
  // helper stays zero-dependency so it cannot assume Node-only globals).
  // Exempt routes (proxy-rules) skip
  // this; their route-level http.response lines cover request tracking.
  // requestId == the X-Trace-Id minted/propagated above.
  logEdge.info("http.request", {
    method: req.method,
    path: pathname,
    requestId: traceId,
    dimension: tier.dimension,
    rateLimited: !result.allowed,
    status: result.allowed ? undefined : 429,
  });

  if (!result.allowed) {
    const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
    return NextResponse.json(
      {
        error: "请求过于频繁，请稍后再试",
        code: "rate_limited",
        retryAfter,
        dimension: tier.dimension,
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(retryAfter),
          "X-RateLimit-Limit": String(result.limit),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(result.resetAt),
          "x-trace-id": traceId,
          ...(origin ? corsHeaders(origin) : {}),
        },
      }
    );
  }

  // No X-RateLimit-* headers on allowed responses: Next.js merges proxy
  // headers onto the route's final response, which would override the accurate
  // per-dimension headers set by route-level 429s (rateLimitResponse). 429s
  // returned by THIS proxy still carry the full X-RateLimit-* set.
  return NextResponse.next({ request: { headers: requestHeaders }, headers: withCors });
}

// The CORS reflection rules live in @/lib/security/cors (unit-tested there:
// four reflection states + Vary: Origin - see cors.test.ts).

export const config = {
  matcher: ["/api/:path*"],
};
