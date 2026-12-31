// ---------------------------------------------------------------------------
// · Email verification (register -> verify link -> verified).
//
// Same token hygiene as the password-reset flow (src/lib/auth/password-reset.ts):
// raw token = `${userId}.${secret}` (32 random bytes base64url); only the
// SHA-256 hash of the FULL token plus an expiry is stored on the User row, so
// a DB leak never exposes usable links and lookup stays O(1). Single-use, and
// re-issuing a verification token invalidates any previous one.
// Single-use under concurrency is enforced by DB OCC on User.version (ADR-0013).
// ---------------------------------------------------------------------------

import crypto from "crypto";
import { findUserByEmail, getUserById, updateUserPersisted, UserValidationError, type User } from "@/lib/auth/store";
import { UserVersionConflictError } from "@/lib/db/persist";
import { hashToken } from "@/lib/auth/token-hash";

/** Verification links expire after 24 hours. */
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60_000;

/**
 * Issue a verification token for the account with `email`. Returns the RAW
 * token (delivered by email / demo response) or null when the account does
 * not exist or is already verified. Throws on DB write failure.
 */
export async function issueEmailVerification(email: string): Promise<string | null> {
  const user = findUserByEmail(email);
  if (!user) return null;
  if (user.emailVerifiedAt) return null; // verified - nothing to verify
  const secret = crypto.randomBytes(32).toString("base64url");
  const token = `${user.id}.${secret}`;
  const tokenHash = hashToken(token);
  const expires = Date.now() + EMAIL_VERIFY_TTL_MS;
  await updateUserPersisted(user, (draft) => {
    draft.verificationTokenHash = tokenHash;
    draft.verificationExpires = expires;
  });
  return token;
}

export type ConsumeResult = { ok: true; email: string; user: User } | { error: string };
export type VerifyResult = { ok: true; email: string; userId: string } | { error: string };

export const VERIFY_ERROR_INVALID = "验证链接无效";
export const VERIFY_ERROR_EXPIRED = "验证链接已失效，请重新发送";

function validateVerificationFields(
  u: Pick<User, "emailVerifiedAt" | "verificationTokenHash" | "verificationExpires">,
  tokenHash: string
): string | null {
  if (!u.verificationTokenHash || !u.verificationExpires || u.emailVerifiedAt) return VERIFY_ERROR_INVALID;
  if (Date.now() > u.verificationExpires) return VERIFY_ERROR_EXPIRED;
  if (u.verificationTokenHash !== tokenHash) return VERIFY_ERROR_INVALID;
  return null;
}

/**
 * Validate a verification token (shape + hash + expiry) without consuming it.
 * Pure check on current store state; consumption happens atomically via
 * `updateUserPersisted` + DB OCC in `verifyEmail`.
 */
export function consumeEmailVerification(token: string): ConsumeResult {
  const idx = token.indexOf(".");
  if (idx <= 0) return { error: VERIFY_ERROR_INVALID };
  const user = getUserById(token.slice(0, idx));
  if (!user) return { error: VERIFY_ERROR_INVALID };
  const err = validateVerificationFields(user, hashToken(token));
  if (err) return { error: err };
  return { ok: true, email: user.email, user };
}

const inFlightVerifyTokens = new Set<string>();

/** Consume a valid token and mark the inbox verified (single-use, DB-first). */
export async function verifyEmail(token: string): Promise<VerifyResult> {
  const pre = consumeEmailVerification(token);
  if ("error" in pre) return pre;
  const now = Date.now();
  const tokenHash = hashToken(token);
  if (inFlightVerifyTokens.has(tokenHash)) return { error: VERIFY_ERROR_INVALID };
  inFlightVerifyTokens.add(tokenHash);
  let user: User;
  try {
    user = await updateUserPersisted(pre.user, (draft) => {
      const err = validateVerificationFields(draft, tokenHash);
      if (err) throw new UserValidationError(err);
      draft.emailVerifiedAt = now;
      draft.verificationTokenHash = undefined;
      draft.verificationExpires = undefined;
    });
  } catch (err) {
    if (err instanceof UserVersionConflictError) return { error: VERIFY_ERROR_INVALID };
    if (err instanceof UserValidationError) return { error: err.message };
    throw err;
  } finally {
    inFlightVerifyTokens.delete(tokenHash);
  }
  return { ok: true, email: user.email, userId: user.id };
}
