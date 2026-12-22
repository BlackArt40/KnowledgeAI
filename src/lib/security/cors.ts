/** CORS for the header-auth public API.
 *
 *  Reflect the Origin only when it's on the allowlist
 *  (CORS_ALLOWED_ORIGINS, comma-separated), and always send Vary: Origin so a
 *  shared CDN cache can't poison a cross-origin response onto a same-origin
 *  request.
 *
 *  Rules:
 *    - Origin listed in CORS_ALLOWED_ORIGINS -> reflect it;
 *    - no allowlist AND not production       -> reflect it (dev / widget);
 *    - no allowlist AND production           -> omit the header (browser blocks);
 *    - allowlist set but Origin not listed   -> omit the header.
 *  Omitting Access-Control-Allow-Origin is the deny path: the preflight fails
 *  and the browser never issues the real request. Never reflect a fallback
 *  origin when denied.
 *
 *  Extracted from src/proxy.ts so the rules are unit-testable under src/lib
 *  (see cors.test.ts; the infra smoke suite only covers them end-to-end).
 *  Keep this module edge-safe: no Node APIs. */
export function corsHeaders(origin: string): Record<string, string> {
  const allowed = (process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const mayReflect =
    allowed.includes(origin) ||
    (allowed.length === 0 && process.env.NODE_ENV !== "production");

  const headers: Record<string, string> = {
    // Prevent cache poisoning - the response varies by Origin.
    Vary: "Origin",
  };
  if (!mayReflect) return headers;

  headers["Access-Control-Allow-Origin"] = origin;
  headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
  headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Trace-Id, X-KAI-Required-Scope";
  headers["Access-Control-Max-Age"] = "86400";
  return headers;
}
