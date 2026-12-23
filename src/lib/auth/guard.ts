// ---------------------------------------------------------------------------
// API route auth + authorization entry points.
//
// Credential parsing and live-account resolution live here (and only here):
//   - resolveAuth()  parses kai-token cookie / Bearer JWT / Bearer kai_sk_ API key,
//                    resolves the live user + workspace, and returns a discriminated
//                    result (or the 401/403 Response to return).
//   - authorize()    adds the standard route gates (API-key scope, capability,
//                    minimum role tier) on top of resolveAuth().
//   - getRequestUser() / getRequestIdentity() are thin era-compatible wrappers
//                    for routes that only need the authenticated identity.
// ---------------------------------------------------------------------------
import { verifyToken } from "@/lib/auth/session";
import { authenticateApiKey } from "@/lib/api-keys/scopes";
import { getUserById, type User } from "@/lib/auth/store";
import { resolveWorkspace } from "@/lib/workspace/store";
import { readRequestCookie } from "@/lib/http/cookies";
import { apiForbidden, apiUnauthorized } from "@/lib/http/errors";
import { atLeastRole, can, type Permission } from "@/lib/auth/policy";
import type { ApiKey } from "@/lib/api-keys/types";
import type { Role } from "@/lib/team/types";

/** Authenticated user resolved from a request. */
export interface RequestUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** The tenant (workspace) this request operates in - resolved from
   *  the `kai-workspace` cookie, validated against workspace membership. */
  workspaceId: string;
}

/** Identity of a signed-in account that may not belong to a tenant yet
 *  (invitee accepting an invite, first-workspace creation). `workspaceId` is
 *  null when nothing resolves - never fall back to the shared default tenant. */
export interface RequestIdentity extends Omit<RequestUser, "workspaceId"> {
  workspaceId: string | null;
}

/**
 * Shared RequestUser constructor: builds a RequestUser from a store
 * User + optional workspace cookie. Used by the API-key path and the
 * bot-integration path, so workspace resolution rules can't drift.
 *
 * Returns null when the account belongs to no tenant at all: a request must
 * never be served on the shared default tenant's behalf.
 */
export function requestUserFromUser(
  user: { id: string; email: string; name: string; role: Role },
  workspaceCookie: string | null = null
): RequestUser | null {
  const workspace = resolveWorkspace(user.id, workspaceCookie);
  if (!workspace) return null;
  return toRequestUser(user, workspace.id);
}

function toRequestUser(
  user: Pick<User, "id" | "email" | "name" | "role">,
  workspaceId: string
): RequestUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    workspaceId,
  };
}

interface Credentials {
  cookieToken: string | null;
  bearerToken: string | null;
}

function readCredentials(req: Request): Credentials {
  const cookieToken = readRequestCookie(req, "kai-token");
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  return { cookieToken, bearerToken };
}

interface SessionResolution {
  user: User;
  workspaceId: string | null;
}

/** Verify a session JWT (cookie or Bearer) and resolve the live account.
 *  Never accepts API keys: a `kai_sk_` token is not a JWT. */
async function resolveSession(req: Request): Promise<SessionResolution | null> {
  const { cookieToken, bearerToken } = readCredentials(req);
  const token = cookieToken || bearerToken;
  if (!token || token.startsWith("kai_sk_")) return null;
  const payload = await verifyToken(token);
  if (!payload) return null;
  // Resolve the live account instead of trusting the token's role/status
  // claims: a demoted or banned user must lose access immediately, not when
  // their 7-day JWT expires. The proxy awaits hydration before routes run, so
  // the store lookup is reliable here.
  const current = getUserById(payload.id);
  if (!current || current.status !== "active") return null;
  const workspace = resolveWorkspace(current.id, readRequestCookie(req, "kai-workspace"));
  return { user: current, workspaceId: workspace?.id ?? null };
}

export interface ResolveAuthOptions {
  /** Only routes with an explicit API-key contract may opt in. */
  allowApiKey?: boolean;
  /** Required scope for API-key callers (JWT sessions pass through). */
  apiKeyScope?: string;
}

export interface ResolvedAuth {
  kind: "session" | "apikey";
  user: RequestUser;
  apiKey: ApiKey | null;
}

export type ResolveAuthResult =
  | { ok: true; auth: ResolvedAuth }
  | { ok: false; error: Response };

/**
 * Single credential-resolution path for API routes.
 * - No/malformed/inactive credentials -> `{ ok: false, error: 401/403 Response }`.
 * - A `kai_sk_` Bearer token is only accepted when `allowApiKey` is true;
 *   otherwise it is not a JWT and resolves to 401.
 * - Accounts that belong to no workspace at all are rejected (401) rather
 *   than served on the shared tenant.
 */
export async function resolveAuth(
  req: Request,
  opts: ResolveAuthOptions = {}
): Promise<ResolveAuthResult> {
  const { bearerToken } = readCredentials(req);
  const keyBearer = bearerToken?.startsWith("kai_sk_") ? bearerToken : null;

  if (opts.allowApiKey === true && keyBearer) {
    const checked = await authenticateApiKey(keyBearer, opts.apiKeyScope);
    if (checked.error || !checked.key) {
      return { ok: false, error: checked.error ?? apiUnauthorized() };
    }
    const owner = getUserById(checked.key.userId);
    if (!owner || owner.status !== "active") return { ok: false, error: apiUnauthorized() };
    const workspace = resolveWorkspace(owner.id, readRequestCookie(req, "kai-workspace"));
    if (!workspace) return { ok: false, error: apiUnauthorized() };
    return {
      ok: true,
      auth: { kind: "apikey", user: toRequestUser(owner, workspace.id), apiKey: checked.key },
    };
  }

  const session = await resolveSession(req);
  if (!session || !session.workspaceId) return { ok: false, error: apiUnauthorized() };
  return {
    ok: true,
    auth: { kind: "session", user: toRequestUser(session.user, session.workspaceId), apiKey: null },
  };
}

/** Thin wrapper: authenticated user or null (legacy call sites). */
export async function getRequestUser(
  req: Request,
  opts: ResolveAuthOptions = {}
): Promise<RequestUser | null> {
  const resolved = await resolveAuth(req, opts);
  return resolved.ok ? resolved.auth.user : null;
}

/** Identity without requiring a tenant: verified session + live account.
 *  For routes that legitimately run BEFORE the caller belongs to a tenant
 *  (accepting/rejecting an invite, first-workspace creation). Never use it to
 *  read tenant data. */
export async function getRequestIdentity(req: Request): Promise<RequestIdentity | null> {
  const session = await resolveSession(req);
  if (!session) return null;
  return {
    id: session.user.id,
    email: session.user.email,
    name: session.user.name,
    role: session.user.role,
    workspaceId: session.workspaceId,
  };
}

export interface AuthorizeOptions extends ResolveAuthOptions {
  /** Capability gate from the role matrix (`src/lib/auth/policy.ts`). */
  permission?: Permission;
  /** Minimum role tier (e.g. "admin" allows owner + admin). */
  minRole?: Role;
}

export type AuthorizeResult =
  | { user: RequestUser; apiKey: ApiKey | null; error: null }
  | { user: null; apiKey: null; error: Response };

/**
 * Authorize an API route: resolve credentials, enforce API-key scope, then
 * require the capability / minimum role tier. Route handlers should use this
 * instead of inlining role arrays or role comparisons.
 */
export async function authorize(
  req: Request,
  opts: AuthorizeOptions = {}
): Promise<AuthorizeResult> {
  const resolved = await resolveAuth(req, {
    allowApiKey: opts.allowApiKey,
    apiKeyScope: opts.apiKeyScope,
  });
  if (!resolved.ok) return { user: null, apiKey: null, error: resolved.error };

  const { user, apiKey } = resolved.auth;
  if (opts.permission && !can(user.role, opts.permission)) {
    return { user: null, apiKey: null, error: apiForbidden() };
  }
  if (opts.minRole && !atLeastRole(user.role, opts.minRole)) {
    return { user: null, apiKey: null, error: apiForbidden() };
  }
  return { user, apiKey, error: null };
}
