// ---------------------------------------------------------------------------
// Security Audit Trail
//
// Append-only, tamper-evident audit log for sensitive operations:
// login / delete / permission changes / data export / config changes.
//
// Tamper evidence (v2 entries):
//   hash = "v2$<kid>$<seq>$<HMAC-SHA256(canonicalJSON(entry), HKDF(audit-hmac))>"
//   prevHash = full `hash` of the immediately preceding entry ("genesis" for
//   the very first), `seq` strictly increases by 1 per entry. Canonical JSON +
//   HMAC covers every field including seq/kid, eliminating `"|"` ambiguity.
//   Pre-upgrade entries keep their legacy HMAC and legacy branch linkage rules
//   (see verifyAuditChain). `kid` lets HMAC verification follow master key
//   rotation via AUTH_SECRET_PREVIOUS.
//
// Retention: AUDIT_RETENTION_DAYS (default 90) + a hard in-memory cap
// (AUDIT_MAX_ENTRIES, default 2000). trimAudit() is invoked by the admin
// cleanup endpoint; the cap is enforced on every write.
// ---------------------------------------------------------------------------

import { persistAuditEvent } from "@/lib/db/persist";
import { uid } from "@/lib/ids";
import { getAuthSecret } from "@/lib/secrets";
import { getMasterKeyring } from "@/lib/keyring";
import {
  buildV2AuditHash,
  getAuditWindowAnchor,
  parseV2Hash,
  setAuditWindowAnchor,
  verifyAuditEntryMac,
} from "@/lib/audit-chain";

const GENESIS_HASH = "genesis";
const AUDIT_SECRET_FALLBACK = "knowledgeai-dev-secret-change-me";
const RETENTION_MS =
  parseInt(process.env.AUDIT_RETENTION_DAYS || "90", 10) * 86_400_000;

export interface AuditEvent {
  id: string;
  actorId: string | null;
  actor: string;
  action: string;
  target: string;
  detail: string;
  ip: string | null;
  createdAt: number;
  prevHash: string;
  hash: string;
  v?: number;
  seq?: number;
  kid?: string;
}

export interface AuditInput {
  actorId?: string | null;
  actor: string;
  action: string;
  target?: string;
  detail?: string;
  ip?: string | null;
}

type Store = AuditEvent[];
const g = globalThis as unknown as {
  __KAI_AUDIT_STORE__?: Store;
  __KAI_AUDIT_TRUNCATED__?: boolean;
};

function store(): Store {
  if (!g.__KAI_AUDIT_STORE__) g.__KAI_AUDIT_STORE__ = [];
  return g.__KAI_AUDIT_STORE__;
}

function maxEntries(): number {
  const parsed = parseInt(process.env.AUDIT_MAX_ENTRIES || "2000", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2000;
}

function auditKeyring(): string[] {
  return getMasterKeyring(getAuthSecret(AUDIT_SECRET_FALLBACK));
}

function anchorForWindow(rows: AuditEvent[]) {
  const tail = rows[rows.length - 1];
  return {
    tailHash: tail.hash,
    tailPrevHash: tail.prevHash,
    tailSeq: tail.seq,
    headHash: rows[0].hash,
    headSeq: rows[0].seq,
  };
}

/** Append a new audit entry (head = newest). Fire-and-forget DB write-through. */
export function recordAudit(input: AuditInput): AuditEvent {
  const s = store();
  const prevHash = s.length > 0 ? s[0].hash : GENESIS_HASH;
  const prevSeq = s[0]?.seq ?? 0;
  const seq = prevSeq + 1;
  const base = {
    id: uid("aud"),
    actorId: input.actorId ?? null,
    actor: input.actor,
    action: input.action,
    target: input.target ?? "",
    detail: input.detail ?? "",
    ip: input.ip ?? null,
    createdAt: Date.now(),
    prevHash,
  };
  const master = auditKeyring()[0];
  const { hash, kid } = buildV2AuditHash(master, base, seq);
  const ev: AuditEvent = { ...base, v: 2, seq, kid, hash };
  s.unshift(ev);
  const cap = maxEntries();
  if (s.length > cap) {
    s.length = cap; // hard cap evicts oldest tail rows
    g.__KAI_AUDIT_TRUNCATED__ = true;
  }
  if (s.length > 0) setAuditWindowAnchor(anchorForWindow(s));
  void persistAuditEvent(ev);
  return ev;
}

/** Re-verify the audit log (in-memory store, newest first).
 *
 *  v2 entries (single-replica chain, ADR-0011):
 *    - HMAC-SHA256 over canonical JSON with HKDF-derived audit key for entry `kid`;
 *    - strict pairwise linkage to the next retained row: prevHash === next.hash
 *      and seq === next.seq + 1 when next is also v2;
 *    - the oldest retained row (tail) must start at GENESIS or match the
 *      recorded truncation anchor set at legitimate cap eviction / retention
 *      trim / verified DB hydration.
 *  Pre-upgrade legacy entries: verified with legacy HMAC (current or previous
 *  master secret) and legacy multi-process sibling link rules (prevHash in the
 *  retained hash set or GENESIS). Legacy dangling links are tolerated ONLY at
 *  the tail and ONLY when they match the recorded truncation anchor — never
 *  blanketed by the `truncated` flag alone.
 */
export function verifyAuditChain(): {
  valid: boolean;
  brokenAt: number;
  truncated: boolean;
  reason?: string;
} {
  const s = store();
  if (s.length === 0) return { valid: true, brokenAt: -1, truncated: false };
  const keyring = auditKeyring();
  const hashes = new Set(s.map((e) => e.hash));
  const anchor = getAuditWindowAnchor();
  const lastIdx = s.length - 1;

  // Window head checkpoint: deleting the newest retained row (s[0]) from
  // memory leaves tail links intact, so check the checkpointed head too.
  if (anchor?.headHash && s[0].hash !== anchor.headHash) {
    return { valid: false, brokenAt: 0, truncated: false, reason: "window head does not match recorded anchor" };
  }

  for (let i = 0; i < s.length; i++) {
    const cur = s[i];
    const parsed = parseV2Hash(cur.hash);
    if (cur.seq !== undefined && cur.hash.startsWith("v2$") && !parsed) {
      return { valid: false, brokenAt: i, truncated: false, reason: "malformed v2 hash envelope" };
    }
    if (!verifyAuditEntryMac(cur, keyring)) {
      return { valid: false, brokenAt: i, truncated: false, reason: "entry HMAC verification failed" };
    }

    if (i < lastIdx) {
      const next = s[i + 1];
      if (parsed) {
        if (cur.prevHash !== next.hash) {
          return { valid: false, brokenAt: i, truncated: false, reason: "v2 chain prevHash link broken (row deleted or reordered)" };
        }
        const nextParsed = parseV2Hash(next.hash);
        if (nextParsed && (cur.seq !== nextParsed.seq + 1 || cur.seq === undefined)) {
          return { valid: false, brokenAt: i, truncated: false, reason: "v2 sequence number discontinuity" };
        }
      } else if (cur.prevHash !== GENESIS_HASH && !hashes.has(cur.prevHash)) {
        // Non-tail legacy entries may branch across sibling processes, but a
        // dangling link to a row missing inside the window is deletion.
        return { valid: false, brokenAt: i, truncated: false, reason: "legacy chain predecessor missing inside window" };
      }
      continue;
    }

    // Oldest retained entry (window tail): must start at GENESIS, or carry a
    // dangling link explained by a legitimate, recorded truncation checkpoint.
    if (cur.prevHash === GENESIS_HASH) {
      if (parsed && cur.seq !== 1) {
        return { valid: false, brokenAt: i, truncated: false, reason: "genesis v2 entry has non-1 sequence number" };
      }
      return { valid: true, brokenAt: -1, truncated: false };
    }
    if (
      g.__KAI_AUDIT_TRUNCATED__ === true &&
      anchor &&
      anchor.tailHash === cur.hash &&
      anchor.tailPrevHash === cur.prevHash &&
      (anchor.tailSeq === undefined || anchor.tailSeq === cur.seq)
    ) {
      return { valid: true, brokenAt: -1, truncated: true };
    }
    return { valid: false, brokenAt: i, truncated: false, reason: "window tail does not match recorded truncation anchor" };
  }
  return { valid: true, brokenAt: -1, truncated: false };
}

/** Filtered retrieval for the admin panel: by action (substring), actor
 *  (name or id substring), and time range (epoch ms). Newest first. */
export function listAudit(opts?: {
  action?: string;
  actor?: string;
  from?: number;
  to?: number;
  limit?: number;
}): { audit: AuditEvent[]; total: number } {
  let rows = store();
  if (opts?.action) rows = rows.filter((r) => r.action.includes(opts.action!));
  if (opts?.actor) {
    const q = opts.actor!.toLowerCase();
    rows = rows.filter((r) => r.actor.toLowerCase().includes(q) || (r.actorId ?? "").toLowerCase().includes(q));
  }
  if (opts?.from !== undefined) rows = rows.filter((r) => r.createdAt >= opts.from!);
  if (opts?.to !== undefined) rows = rows.filter((r) => r.createdAt <= opts.to!);
  return { audit: rows.slice(0, opts?.limit ?? 50), total: rows.length };
}

/** Retention policy: drop entries older than AUDIT_RETENTION_DAYS.
 *  Returns the number of entries removed. */
export function trimAudit(): number {
  const s = store();
  const cutoff = Date.now() - RETENTION_MS;
  const before = s.length;
  const kept = s.filter((e) => e.createdAt >= cutoff);
  g.__KAI_AUDIT_STORE__ = kept;
  if (kept.length !== before) {
    g.__KAI_AUDIT_TRUNCATED__ = true;
    // Record the new oldest-retained boundary as a legitimate truncation anchor.
    setAuditWindowAnchor(kept.length > 0 ? anchorForWindow(kept) : null);
  }
  return before - kept.length;
}
