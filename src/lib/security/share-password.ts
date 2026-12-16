// ---------------------------------------------------------------------------
// Share-password hashing (L-2) - PBKDF2 with a per-share random salt.
//
// Report / document / KB share links protect their optional password with a
// per-share random salt + 100k-iteration PBKDF2 (same primitive as user
// passwords). Stored format: `pbkdf2-sha256$<iters>$<salt>$<hash>`.
//
// 2026-11-28 re-review: the legacy unsalted-SHA-256 branch was removed.
// 2026-12-16: KB / 文档分享链接已落库（KbShare / DocShare），密码哈希随行持久化，
// 重启后仍可校验；历史格式仍只认 PBKDF2 前缀，其余一律按「密码错误」处理。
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
