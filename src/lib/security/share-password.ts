// ---------------------------------------------------------------------------
// Share-password hashing (L-2) - PBKDF2 with a per-share random salt.
//
// Report / document / KB share links protect their optional password with a
// per-share random salt + 100k-iteration PBKDF2 (same primitive as user
// passwords). Stored format: `pbkdf2-sha256$<iters>$<salt>$<hash>`.
//
// 2026-11-28 re-review: the legacy unsalted-SHA-256 branch was removed. Share
// links live in an in-memory Map (no Prisma model, no persist/hydrate), and
// every write path has produced the PBKDF2 format for a long time - a legacy
// SHA-256 value could never exist in the store, so the branch was unreachable.
// A stored value without the PBKDF2 prefix is now simply "wrong password".
// ---------------------------------------------------------------------------

import crypto from "crypto";

const ALGORITHM = "pbkdf2-sha256";
const ITERATIONS = 100_000;
const KEYLEN = 32; // 256-bit derived key
const SALT_LEN = 16;

/** Hash a plaintext share password (random salt + PBKDF2). */
export function hashSharePassword(plaintext: string): string {
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = crypto.pbkdf2Sync(plaintext, salt, ITERATIONS, KEYLEN, "sha256");
  return `${ALGORITHM}$${ITERATIONS}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

/** Verify a plaintext password against a stored PBKDF2 hash. */
export function verifySharePassword(plaintext: string, stored: string): boolean {
  if (!stored.startsWith(`${ALGORITHM}$`)) return false;
  const parts = stored.split("$");
  if (parts.length !== 4) return false;
  const iters = parseInt(parts[1], 10);
  if (!Number.isFinite(iters) || iters <= 0) return false;
  const salt = Buffer.from(parts[2], "base64");
  const expected = Buffer.from(parts[3], "base64");
  const hash = crypto.pbkdf2Sync(plaintext, salt, iters, KEYLEN, "sha256");
  // timingSafeEqual throws on a length mismatch (malformed/corrupt stored
  // value) - guard so a bad row returns "wrong password", not a 500.
  if (expected.length !== hash.length) return false;
  return crypto.timingSafeEqual(hash, expected);
}
