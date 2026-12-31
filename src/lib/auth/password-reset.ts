// ---------------------------------------------------------------------------
// · Password reset (forgot-password flow).
//
// Token design: raw token = `${userId}.${secret}` where secret is 32 random
// bytes (base64url, 43 chars). We persist ONLY the SHA-256 hash of the FULL
// token plus an expiry on the User row, so:
//   - a DB leak never exposes usable reset links (hash only),
//   - lookup is O(1) via the userId prefix (no full-store scan),
//   - the token is single-use (cleared on successful reset).
//
// Flow: POST /api/auth/forgot-password  -> issuePasswordReset(email) returns
// the raw token (delivered by email / demo response), the route audits the
// request. POST /api/auth/reset-password  -> resetPassword(token, newPassword)
// verifies hash + expiry, rehashes the password, clears the token, revokes
// ALL of the user's sessions (old JWTs blacklisted via their jti) and clears
// the login lockout - the user must sign in again with the new password.
// Single-use under concurrency is enforced by DB OCC on User.version
// (updateMany matching expectedVersion): concurrent replays have exactly one
// DB winner, so only the winner commits memory and revokes sessions (ADR-0013).
// ---------------------------------------------------------------------------

import crypto from "crypto";
import { findUserByEmail, getUserById, updateUserPersisted, clearLockout, UserValidationError, type User } from "@/lib/auth/store";
import { hashPassword } from "@/lib/auth/session";
import { UserVersionConflictError } from "@/lib/db/persist";
import { getSecurity, revokeSession } from "@/lib/security/store";
import { hashToken } from "@/lib/auth/token-hash";
import { revokeJti } from "@/lib/jti-blacklist";
import { log } from "@/lib/observability/log";

/** Reset links expire after 30 minutes. */
const PASSWORD_RESET_TTL_MS = 30 * 60_000;

/**
 * Issue a reset token for the account with `email`. Returns the RAW token
 * (to deliver to the owner) or null when no such account exists - callers
 * must respond identically either way to avoid user enumeration. Throws on DB
 * write failure so no unpersisted link is ever handed out.
 */
export async function issuePasswordReset(email: string): Promise<string | null> {
  const user = findUserByEmail(email);
  if (!user) return null;
  // Invalidate any previous reset token (single active reset per account).
  const secret = crypto.randomBytes(32).toString("base64url");
  const token = `${user.id}.${secret}`;
  const tokenHash = hashToken(token);
  const expires = Date.now() + PASSWORD_RESET_TTL_MS;
  await updateUserPersisted(user, (draft) => {
    draft.passwordResetTokenHash = tokenHash;
    draft.passwordResetExpires = expires;
  });
  return token;
}

export type ResetResult =
  | { user: User }
  | { error: string };

export const RESET_ERROR_INVALID = "重置链接无效";
export const RESET_ERROR_EXPIRED = "重置链接已失效，请重新申请";

function validateResetTokenFields(
  u: Pick<User, "passwordResetTokenHash" | "passwordResetExpires">,
  tokenHash: string
): string | null {
  if (!u.passwordResetTokenHash || !u.passwordResetExpires) return RESET_ERROR_INVALID;
  if (Date.now() > u.passwordResetExpires) return RESET_ERROR_EXPIRED;
  if (u.passwordResetTokenHash !== tokenHash) return RESET_ERROR_INVALID;
  return null;
}

/**
 * Validate a reset token (shape + hash + expiry) without consuming it.
 * Pure check on the current store state; consumption happens atomically via
 * `updateUserPersisted` + DB OCC in `resetPassword`.
 */
export function consumePasswordReset(token: string): ResetResult {
  const idx = token.indexOf(".");
  if (idx <= 0) return { error: RESET_ERROR_INVALID };
  const user = getUserById(token.slice(0, idx));
  if (!user) return { error: RESET_ERROR_INVALID };
  const err = validateResetTokenFields(user, hashToken(token));
  if (err) return { error: err };
  return { user };
}

// 首个 await 之前的同步占位：保证并发重放时先发起者确定性胜出；
// finally 释放占位（DB 失败时原令牌仍可重试），持久化单次性由用户锁 + DB OCC 兜底。
const inFlightResetTokens = new Set<string>();

/**
 * Consume a valid reset token and set the new password. On success:
 * password rehashed (PBKDF2), token cleared in DB first (OCC) then memory,
 * every session revoked and any login lockout lifted. On transient DB failure
 * the token stays valid so the user can retry with the same link.
 */
export async function resetPassword(
  token: string,
  newPassword: string
): Promise<{ ok: true; userId: string; email: string; name: string } | { error: string }> {
  // Validate the password BEFORE consuming so a typo'd short password
  // doesn't burn the single-use link.
  if (newPassword.length < 8) return { error: "新密码至少 8 位" };

  const pre = consumePasswordReset(token);
  if ("error" in pre) return pre;

  const tokenHash = hashToken(token);
  if (inFlightResetTokens.has(tokenHash)) return { error: RESET_ERROR_INVALID };
  inFlightResetTokens.add(tokenHash);

  let user: User;
  try {
    const passwordHash = await hashPassword(newPassword);
    user = await updateUserPersisted(pre.user, (draft) => {
      const err = validateResetTokenFields(draft, tokenHash);
      if (err) throw new UserValidationError(err);
      draft.passwordHash = passwordHash;
      draft.passwordResetTokenHash = undefined;
      draft.passwordResetExpires = undefined;
    });
  } catch (err) {
    // 跨进程并发或外部改库导致的输家：按令牌已被使用返回统一错误。
    if (err instanceof UserVersionConflictError) return { error: RESET_ERROR_INVALID };
    if (err instanceof UserValidationError) return { error: err.message };
    throw err;
  } finally {
    inFlightResetTokens.delete(tokenHash);
  }

  // Forced re-login: blacklist every existing session's jti (including the
  // current one - we can't tell which device is which, so all must go).
  for (const s of getSecurity(user.id).sessions) {
    try {
      await revokeSession(user.id, s.id);
    } catch (err) {
      // Password reset is already committed in DB: session-row cleanup failure
      // must not report the reset as failed. Still blacklist the JWT jti locally
      // so the old token cannot keep authenticating after a password change.
      revokeJti(s.id);
      log.error({ err, userId: user.id, sessionId: s.id }, "[auth] resetPassword revokeSession DB write failed");
    }
  }
  clearLockout(user.email);
  return { ok: true, userId: user.id, email: user.email, name: user.name };
}
