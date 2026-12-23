// ---------------------------------------------------------------------------
// API-key scope enforcement for the public API surface.
//
// ApiKey.scopes are stored at creation time (see SCOPES in api-keys/types.ts).
// The /api/v1/* prefix was merged into /api/*, so the documented
// public routes enforce scopes directly:
//   - requests authenticated with an API key (Bearer kai_sk_...) must carry
//     the scope required by the route, otherwise 403;
//   - JWT-authenticated requests (cookie/bearer session token) pass - they
//     are the key owner's own session and already carry full privileges.
// ---------------------------------------------------------------------------

import { validateApiKeyShared } from "@/lib/api-keys/store";
import type { ApiKey } from "@/lib/api-keys/types";

export interface ScopeCheck {
  /** The validated API key when this request authenticated via an API key. */
  key: ApiKey | null;
  /** Non-null when authentication via API key failed (401) or the key lacks
   *  the required scope (403). The route must short-circuit with this. */
  error: Response | null;
}

/**
 * Validate an API-key secret and (when `scope` is given) require that scope.
 * Shared by `requireApiKeyScope` (public routes) and `resolveAuth`/`authorize`
 * in `src/lib/auth/guard.ts`.
 */
export async function authenticateApiKey(secret: string, scope?: string): Promise<ScopeCheck> {
  // Shared validation (memory fast path + throttled DB fallback) so a key
  // created on another instance validates here without a restart.
  const key = await validateApiKeyShared(secret);
  if (!key) {
    return {
      key: null,
      error: Response.json(
        { error: "无效的 API Key", code: "unauthorized" },
        { status: 401 }
      ),
    };
  }
  if (scope && !key.scopes.includes(scope)) {
    return {
      key: null,
      error: Response.json(
        { error: `API Key 缺少所需权限: ${scope}`, code: "forbidden" },
        { status: 403, headers: { "X-KAI-Required-Scope": scope } }
      ),
    };
  }
  return { key, error: null };
}

/**
 * Enforce `scope` for API-key callers of a public route.
 * JWT callers are never rejected here (routes apply their own RBAC checks).
 */
export async function requireApiKeyScope(req: Request, scope: string): Promise<ScopeCheck> {
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!bearerToken || !bearerToken.startsWith("kai_sk_")) {
    return { key: null, error: null };
  }
  return authenticateApiKey(bearerToken, scope);
}
