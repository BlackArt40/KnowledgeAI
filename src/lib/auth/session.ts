// ---------------------------------------------------------------------------
// Auth — JWT session utilities via jose (HS256, Web Crypto underneath).
// jose is the de-facto standard JWT library (already in the dependency tree
// through Auth.js v5); replaced the hand-rolled HMAC JWT in 2026-08 (P7-5).
//
// There is no legacy-format branch here: the old implementation was already
// HS256 with the same AUTH_SECRET, so its tokens are ordinary JWTs and jose
// verifies them unchanged (wire-compat is asserted in session.test.ts). Any
// token that is not a standard HS256 JWT is rejected by the signature check.
// ---------------------------------------------------------------------------

import { SignJWT, jwtVerify, base64url } from "jose";
import { getAuthSecret } from "@/lib/secrets";
import { isJtiRevoked, rememberRevokedJti, sharedIsJtiRevoked } from "@/lib/jti-blacklist";

// Compat re-exports: the blacklist implementation lives in @/lib/jti-blacklist
// (extracted so security/store can revoke jti without importing the auth module).
export { revokeJti } from "@/lib/jti-blacklist";
export { isJtiRevoked };

// P0-2: production refuses to start without AUTH_SECRET - never fall back to
// a hardcoded signing key in prod (would let anyone forge sessions).
const SECRET = getAuthSecret("dev-secret-change-in-production");
const secretKey = new TextEncoder().encode(SECRET);

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: "owner" | "admin" | "editor" | "viewer";
}

/** Create a signed JWT for a user. `opts.jti` (default: random UUID) lets
 *  callers tie the token to an active session record so revoking that session
 *  (settings -> 注销设备) also invalidates the token (P1-3). */
export async function createToken(
  user: AuthUser,
  expiresInSeconds = 7 * 86400,
  opts: { jti?: string } = {}
): Promise<string> {
  return new SignJWT({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    jti: opts.jti ?? crypto.randomUUID(),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(Math.floor(Date.now() / 1000) + expiresInSeconds)
    .sign(secretKey);
}

// ── Pre-auth token (2FA forced enrollment) ────────────────────────────────
//
// When an admin requires 2FA for a role and a user without 2FA tries to log
// in, the password is verified but no session is issued yet. Instead a short-
// lived pre-auth token (purpose: "2fa-enroll") is returned so the client can
// complete TOTP enrollment. Only after enrollment succeeds does the user get a
// real session token. Reuses the same HMAC key as session JWTs.

export interface PreAuthPayload {
  id: string;
  email: string;
  name: string;
  role: string;
  purpose: "2fa-enroll";
  exp: number;
}

/** Create a short-lived pre-auth token for 2FA forced enrollment (default 5 min). */
export async function createPreAuthToken(user: AuthUser, expiresInSeconds = 5 * 60): Promise<string> {
  return new SignJWT({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    purpose: "2fa-enroll",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(Math.floor(Date.now() / 1000) + expiresInSeconds)
    .sign(secretKey);
}

/** Verify a pre-auth token and return its payload, or null if invalid/expired/wrong purpose. */
export async function verifyPreAuthToken(token: string): Promise<PreAuthPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey, { algorithms: ["HS256"] });
    if (payload.purpose !== "2fa-enroll") return null;
    if (typeof payload.id !== "string" || typeof payload.email !== "string") return null;
    return {
      id: payload.id,
      email: payload.email,
      name: typeof payload.name === "string" ? payload.name : "",
      role: typeof payload.role === "string" ? payload.role : "",
      purpose: "2fa-enroll",
      exp: typeof payload.exp === "number" ? payload.exp : 0,
    };
  } catch {
    return null;
  }
}

// ── P1-3 / F5: JWT revocation (jti blacklist) ─────────────────────────────
//
// Every token carries a `jti` tied to its session id; revoking a session adds
// the jti to the blacklist (local Map + optional shared Redis mirror) and
// verifyToken() rejects it. The implementation lives in @/lib/jti-blacklist;
// this module re-exports revokeJti/isJtiRevoked for existing callers.

/** Verify a JWT and return the full verified claims, including the session
 *  `jti`. Routes that must act on the session itself (logout) need the jti;
 *  everything else should keep using verifyToken() so the session id never
 *  leaks into ordinary auth flows. */
export async function verifyTokenClaims(
  token: string
): Promise<(AuthUser & { jti?: string }) | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey, { algorithms: ["HS256"] });
    // Reject scoped tokens such as the 2FA-enrollment pre-auth token. Only
    // purposeless session JWTs issued by createToken() are valid session
    // credentials; a token carrying a `purpose` field must be verified by its
    // dedicated verifier (verifyPreAuthToken), never treated as a session.
    // Without this check, a preAuthToken (same HMAC key, same JWT shape) would
    // be accepted here, letting users bypass forced 2FA enrollment.
    if (payload.purpose) return null;
    if (typeof payload.id !== "string" || typeof payload.email !== "string" || typeof payload.role !== "string") {
      return null;
    }
    // P1-3: a revoked jti (session terminated from settings) invalidates the
    // token even though its signature + expiry are still valid.
    if (typeof payload.jti === "string") {
      if (isJtiRevoked(payload.jti)) return null;
      // F5: a revocation made on another instance only lives in the shared
      // store - check it on a local miss and warm the local Map so later
      // requests (and a Redis flap) keep rejecting it.
      if (await sharedIsJtiRevoked(payload.jti)) {
        rememberRevokedJti(payload.jti);
        return null;
      }
    }
    return {
      id: payload.id,
      email: payload.email,
      name: typeof payload.name === "string" ? payload.name : "",
      role: payload.role as AuthUser["role"],
      jti: typeof payload.jti === "string" ? payload.jti : undefined,
    };
  } catch {
    return null;
  }
}

/** Verify a JWT and return the user, or null if invalid/expired. */
export async function verifyToken(token: string): Promise<AuthUser | null> {
  const claims = await verifyTokenClaims(token);
  if (!claims) return null;
  return { id: claims.id, email: claims.email, name: claims.name, role: claims.role };
}

/** Hash a password using PBKDF2 (Web Crypto). */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const hash = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2$100000$${base64url.encode(salt)}$${base64url.encode(new Uint8Array(hash))}`;
}

/** Constant-time byte comparison (F10).
 *
 *  Password/PBKDF2 verification used `===` on the encoded strings, which
 *  short-circuits on the first differing character and leaks how many leading
 *  bytes of the derived hash matched - a timing side channel on an
 *  unauthenticated endpoint. The length check is safe to short-circuit: the
 *  derived key is a fixed 32 bytes, so a length mismatch is not secret. */
function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Verify a password against a hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  // copy into an ArrayBuffer-backed view (BufferSource for subtle.deriveBits)
  const salt = new Uint8Array(base64url.decode(parts[2]));
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const hash = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  // F10: compare the raw derived bytes in constant time (was `===` on the
  // base64url strings).
  return timingSafeEqualBytes(new Uint8Array(hash), new Uint8Array(base64url.decode(parts[3])));
}

