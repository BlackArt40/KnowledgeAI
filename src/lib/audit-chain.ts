// ---------------------------------------------------------------------------
// Pure audit hash-chain primitives (canonical JSON HMAC v2 + legacy HMAC).
//
// Lives at top-level src/lib (like jti-blacklist.ts) so BOTH
// src/lib/security/audit.ts and src/lib/db/hydrate/feeds.ts can import it
// statically without a db ↔ security module cycle (architecture.test.ts).
//
// v2 `hash` string doubles as the DB-persisted envelope so no Prisma migration
// or JSON-in-detail reshaping is needed:
//   hash     = "v2$<kid>$<seq>$<hmacSha256Hex>"
//   prevHash = parent's full `hash` string ("genesis" for the very first entry)
// The HMAC key is HKDF-derived ("audit-hmac" purpose) for the master secret
// identified by <kid>, and covers `seq`, `kid`, `prevHash` and every audit
// field via canonical JSON (sorted keys, explicit null/number types), removing
// the cross-field `"|"` concatenation ambiguity.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import { derivePurposeKey, findSecretByKid, kidForSecret } from "@/lib/keyring";

const V2_HASH_RE = /^v2\$([0-9a-f]{16})\$([1-9]\d*)\$([0-9a-f]{64})$/;
const LEGACY_HASH_RE = /^[0-9a-f]{64}$/;

export interface AuditPayloadFields {
  id: string;
  actorId: string | null;
  actor: string;
  action: string;
  target: string;
  detail: string;
  ip: string | null;
  createdAt: number;
  prevHash: string;
}

export interface AuditVerifiableEvent extends AuditPayloadFields {
  hash: string;
  v?: number;
  seq?: number;
  kid?: string;
}

export interface ParsedV2Hash {
  kid: string;
  seq: number;
  mac: string;
}

export interface AuditWindowAnchor {
  tailHash: string;
  tailPrevHash: string;
  tailSeq?: number;
  headHash?: string;
  headSeq?: number;
}

// Module-local checkpoint of the oldest retained row at the moment of a
// legitimate cap eviction / retention trim / verified DB hydration. Deleting
// the oldest retained row afterwards shifts the tail away from this anchor.
let windowAnchor: AuditWindowAnchor | null = null;

export function setAuditWindowAnchor(anchor: AuditWindowAnchor | null): void {
  windowAnchor = anchor ? { ...anchor } : null;
}

export function getAuditWindowAnchor(): AuditWindowAnchor | null {
  return windowAnchor ? { ...windowAnchor } : null;
}

/** Deterministic JSON: object keys sorted, explicit nulls, finite numbers. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in canonical JSON");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  throw new Error(`unsupported type in canonical JSON: ${typeof value}`);
}

function v2CanonicalPayload(base: AuditPayloadFields, seq: number, kid: string): string {
  return canonicalJson({
    v: 2,
    seq,
    kid,
    prevHash: base.prevHash,
    id: base.id,
    actorId: base.actorId ?? null,
    actor: base.actor,
    action: base.action,
    target: base.target,
    detail: base.detail,
    ip: base.ip ?? null,
    createdAt: base.createdAt,
  });
}

export function parseV2Hash(hash: string): ParsedV2Hash | null {
  const m = V2_HASH_RE.exec(hash);
  if (!m) return null;
  const seq = Number(m[2]);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  return { kid: m[1], seq, mac: m[3] };
}

/** Compute a v2 chained hash string for a new entry. */
export function buildV2AuditHash(
  masterSecret: string,
  base: AuditPayloadFields,
  seq: number
): { hash: string; kid: string } {
  const kid = kidForSecret(masterSecret);
  const mac = crypto
    .createHmac("sha256", derivePurposeKey(masterSecret, "audit-hmac"))
    .update(v2CanonicalPayload(base, seq, kid))
    .digest("hex");
  return { hash: `v2$${kid}$${seq}$${mac}`, kid };
}

/** Pre-upgrade legacy HMAC ("|" concatenation, raw AUTH_SECRET). */
export function computeLegacyAuditHash(masterSecret: string, base: AuditPayloadFields): string {
  const parts = [
    base.prevHash,
    base.id,
    base.actorId ?? "",
    base.actor,
    base.action,
    base.target,
    base.detail,
    base.ip ?? "",
    String(base.createdAt),
  ];
  return crypto.createHmac("sha256", masterSecret).update(parts.join("|")).digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Verify an entry's MAC: v2 canonical JSON HMAC with the kid-matching keyring
 *  secret, or legacy HMAC against current/previous secrets. */
export function verifyAuditEntryMac(ev: AuditVerifiableEvent, keyring: readonly string[]): boolean {
  const v2 = parseV2Hash(ev.hash);
  if (v2) {
    if (ev.seq !== undefined && ev.seq !== v2.seq) return false;
    if (ev.kid !== undefined && ev.kid !== v2.kid) return false;
    const master = findSecretByKid(keyring, v2.kid);
    if (!master) return false;
    const mac = crypto
      .createHmac("sha256", derivePurposeKey(master, "audit-hmac"))
      .update(v2CanonicalPayload(ev, v2.seq, v2.kid))
      .digest("hex");
    return safeHexEqual(mac, v2.mac);
  }
  if (!LEGACY_HASH_RE.test(ev.hash)) return false;
  for (const master of keyring) {
    if (safeHexEqual(computeLegacyAuditHash(master, ev), ev.hash)) return true;
  }
  return false;
}
