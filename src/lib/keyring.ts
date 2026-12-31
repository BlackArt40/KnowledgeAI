// ---------------------------------------------------------------------------
// Master-secret keyring + HKDF-SHA256 purpose separation (P1-6).
//
// A single master secret (AUTH_SECRET) is never used directly as an AES key,
// JWT HMAC key or audit HMAC key. Each purpose derives its own 256-bit key via
// HKDF-SHA256 with a distinct `info` label, and each master secret gets a
// deterministic key id (`kid`) = first 16 hex chars of SHA-256(secret). Deriving
// `kid` from the secret itself means no separate kid config can drift out of
// sync with AUTH_SECRET.
//
// Rotation keyring:
//   current master = getAuthSecret(fallback) (resolved dynamically per call)
//   previous masters = AUTH_SECRET_PREVIOUS (comma-separated, optional)
// Cache keys include the full master secret value, so `vi.stubEnv("AUTH_SECRET")`
// or runtime rotation always produces fresh derived keys.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";

export type KeyPurpose = "enc" | "jwt" | "audit-hmac";

const HKDF_SALT = Buffer.from("knowledgeai-p1-6-keyring", "utf8");
const PURPOSE_INFO: Record<KeyPurpose, string> = {
  enc: "knowledgeai/p1-6/aes-256-gcm",
  jwt: "knowledgeai/p1-6/jwt-hs256",
  "audit-hmac": "knowledgeai/p1-6/audit-hmac-sha256",
};

// Module-local cache keyed by purpose + secret value (NOT a single global key).
const keyCache = new Map<string, Buffer>();
const KEY_CACHE_MAX = 512;

/** Derive the 256-bit key for `purpose` from a master secret (HKDF-SHA256). */
export function derivePurposeKey(masterSecret: string, purpose: KeyPurpose): Buffer {
  const cacheKey = `${purpose}:${masterSecret}`;
  const hit = keyCache.get(cacheKey);
  if (hit) return hit;
  const key = Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(masterSecret, "utf8"), HKDF_SALT, PURPOSE_INFO[purpose], 32)
  );
  if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
  keyCache.set(cacheKey, key);
  return key;
}

/** Deterministic key id for a master secret (16 lowercase hex chars). */
export function kidForSecret(masterSecret: string): string {
  return crypto.createHash("sha256").update(`kai-kid:${masterSecret}`, "utf8").digest("hex").slice(0, 16);
}

/** Active keyring = [current master, ...previous masters] (deduped, non-empty).
 *  `AUTH_SECRET_PREVIOUS` is a comma-separated list of retired master secrets. */
export function getMasterKeyring(currentSecret: string): string[] {
  const out: string[] = [currentSecret];
  const seen = new Set(out);
  const raw = process.env.AUTH_SECRET_PREVIOUS ?? "";
  for (const part of raw.split(",")) {
    const prev = part.trim();
    if (prev && !seen.has(prev)) {
      seen.add(prev);
      out.push(prev);
    }
  }
  return out;
}

/** Find the master secret in `keyring` matching `kid`, if any. */
export function findSecretByKid(keyring: readonly string[], kid: string): string | undefined {
  for (const secret of keyring) {
    if (kidForSecret(secret) === kid) return secret;
  }
  return undefined;
}
