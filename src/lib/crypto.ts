// ---------------------------------------------------------------------------
// Encryption utility - AES-256-GCM for encrypting sensitive data at rest.
//
// Used for:
//   - API key secrets (stored encrypted in DB)
//   - 2FA TOTP secrets (stored encrypted in DB)
//   - User model API keys (stored encrypted in DB)
//
// v2 ciphertext string format:
//   v2.<kid>.<ivBase64>.<tagBase64>.<dataBase64>
//   Key = HKDF-SHA256(AUTH_SECRET, info=".../aes-256-gcm") for the master secret
//   matching <kid>. Standard base64 never contains '.', and legacy ciphertext is
//   JSON (starts with '{'), so the "v2." prefix can never collide with legacy.
//
// Legacy ciphertexts are JSON { iv, data, tag } using HKDF salt="knowledgeai",
// info="encryption-key". They remain decryptable with the current master secret
// and, during rotation, with any master secret in AUTH_SECRET_PREVIOUS. Legacy
// plaintext strings (not matching either format) are still returned as-is.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import { getAuthSecret } from "@/lib/secrets";
import { derivePurposeKey, findSecretByKid, getMasterKeyring, kidForSecret } from "@/lib/keyring";

const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH = 32; // 256 bits
const IV_LENGTH = 12;  // 96 bits (recommended for GCM)
const V2_PREFIX = "v2.";
const SECRET_FALLBACK = "knowledgeai-dev-secret-change-me";

export interface EncryptedData {
  iv: string;        // Base64 IV
  data: string;      // Base64 ciphertext
  tag: string;       // Base64 auth tag
  v?: number;        // 2 for HKDF purpose-separated key; undefined = legacy
  kid?: string;      // key id of the master secret (v2 only)
}

function currentMasterSecret(): string {
  return getAuthSecret(SECRET_FALLBACK);
}

/** Legacy pre-rotation encryption key (kept for decrypting pre-upgrade rows). */
function legacyEncryptionKey(masterSecret: string): Buffer {
  return crypto.hkdfSync(
    "sha256",
    Buffer.from(masterSecret, "utf8"),
    Buffer.from("knowledgeai"),
    "encryption-key",
    KEY_LENGTH
  ) as unknown as Buffer;
}

function encryptWithKey(plaintext: string, key: Buffer): EncryptedData {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf-8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64"),
    data: encrypted.toString("base64"),
    tag: tag.toString("base64"),
  };
}

function decryptWithKey(enc: EncryptedData, key: Buffer): string {
  const iv = Buffer.from(enc.iv, "base64");
  const tag = Buffer.from(enc.tag, "base64");
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(enc.data, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf-8");
}

function parseV2Envelope(value: string): { kid: string; enc: EncryptedData } | null {
  if (!value.startsWith(V2_PREFIX)) return null;
  const parts = value.split(".");
  if (parts.length !== 5 || parts[0] !== "v2") return null;
  const [, kid, iv, tag, data] = parts;
  if (!/^[0-9a-f]{16}$/.test(kid) || !iv || !tag || data === undefined) return null;
  return { kid, enc: { iv, data, tag } };
}

/** Encrypt a string using AES-256-GCM with the current purpose-derived key. */
export function encrypt(plaintext: string): EncryptedData {
  const master = currentMasterSecret();
  const key = derivePurposeKey(master, "enc");
  return { ...encryptWithKey(plaintext, key), v: 2, kid: kidForSecret(master) };
}

/** Decrypt data produced by encrypt() (or legacy {iv,data,tag}). */
export function decrypt(enc: EncryptedData): string {
  const keyring = getMasterKeyring(currentMasterSecret());
  if (enc.kid) {
    const master = findSecretByKid(keyring, enc.kid);
    if (!master) throw new Error(`Unknown encryption kid: ${enc.kid} (set AUTH_SECRET_PREVIOUS when rotating)`);
    return decryptWithKey(enc, derivePurposeKey(master, "enc"));
  }
  return decryptWithKey(enc, derivePurposeKey(keyring[0], "enc"));
}

/** Encrypt and serialize to a single versioned string (for DB storage). */
export function encryptToString(plaintext: string): string {
  const enc = encrypt(plaintext);
  return `${V2_PREFIX}${enc.kid}.${enc.iv}.${enc.tag}.${enc.data}`;
}

/** Deserialize and decrypt from a string. Legacy plaintext values are
 *  returned as-is (pre-encryption rows); encrypted values that fail to decrypt
 *  (tampered GCM tag, or AUTH_SECRET rotated without AUTH_SECRET_PREVIOUS)
 *  THROW so callers treat them as invalid instead of matching ciphertext. */
export function decryptFromString(serialized: string): string {
  const v2 = parseV2Envelope(serialized);
  if (v2) {
    return decrypt({ ...v2.enc, kid: v2.kid });
  }
  if (serialized.startsWith(V2_PREFIX)) throw new Error("Malformed v2 ciphertext envelope");
  if (!isEncrypted(serialized)) return serialized; // legacy plaintext
  const enc = JSON.parse(serialized) as EncryptedData;
  const keyring = getMasterKeyring(currentMasterSecret());
  // Try current master first (no-rotation fast path + original error semantics),
  // then previous masters from AUTH_SECRET_PREVIOUS for legacy rows.
  let lastErr: unknown;
  for (const master of keyring) {
    try {
      return decryptWithKey(enc, legacyEncryptionKey(master));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/** Check if a string looks like encrypted data (v2 envelope or legacy JSON). */
export function isEncrypted(value: string): boolean {
  if (parseV2Envelope(value)) return true;
  try {
    const parsed = JSON.parse(value);
    return parsed.iv && parsed.data && parsed.tag;
  } catch {
    return false;
  }
}
