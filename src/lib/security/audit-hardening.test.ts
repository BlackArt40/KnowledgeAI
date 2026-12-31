import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuditWindowAnchor } from "@/lib/audit-chain";
import { buildV2AuditHash, computeLegacyAuditHash } from "@/lib/audit-chain";
import { kidForSecret } from "@/lib/keyring";
import { listAudit, recordAudit, trimAudit, verifyAuditChain, type AuditEvent } from "./audit";

const SECRET_A = "audit-master-A-0123456789abcdef012345";
const SECRET_B = "audit-master-B-9876543210fedcba987654";

const g = globalThis as unknown as {
  __KAI_AUDIT_STORE__?: AuditEvent[];
  __KAI_AUDIT_TRUNCATED__?: boolean;
};

function resetAudit() {
  g.__KAI_AUDIT_STORE__ = [];
  g.__KAI_AUDIT_TRUNCATED__ = false;
  setAuditWindowAnchor(null);
}

beforeEach(() => {
  resetAudit();
  vi.stubEnv("AUTH_SECRET", SECRET_A);
  vi.stubEnv("AUTH_SECRET_PREVIOUS", "");
  delete process.env.AUDIT_MAX_ENTRIES;
});

afterEach(() => {
  resetAudit();
  vi.unstubAllEnvs();
});

describe("audit v2 canonical JSON HMAC chain", () => {
  it("writes v2 hash envelopes with monotonic seq and kid and verifies cleanly", () => {
    const e1 = recordAudit({ actor: "alice", action: "login", target: "t1" });
    const e2 = recordAudit({ actor: "bob", action: "kb.delete", target: "t2", detail: "x|y" });

    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(e1.kid).toBe(kidForSecret(SECRET_A));
    expect(e1.hash.startsWith(`v2$${kidForSecret(SECRET_A)}$1$`)).toBe(true);
    expect(e2.prevHash).toBe(e1.hash);
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: false });
    expect(listAudit().total).toBe(2);
  });

  it("eliminates cross-field pipe-delimiter ambiguity and rejects field boundary splicing", () => {
    const common = {
      id: "aud_fixed",
      actorId: null,
      actor: "tester",
      action: "test",
      ip: null,
      createdAt: 1_700_000_000_000,
      prevHash: "genesis",
    };
    const a = { ...common, target: "alpha|beta", detail: "gamma" };
    const b = { ...common, target: "alpha", detail: "beta|gamma" };

    // Under legacy "|" join these two distinct field assignments collide byte-for-byte.
    expect(computeLegacyAuditHash(SECRET_A, a)).toBe(computeLegacyAuditHash(SECRET_A, b));
    // Canonical JSON + v2 HMAC separates them unambiguously.
    const h1 = buildV2AuditHash(SECRET_A, a, 1).hash;
    const h2 = buildV2AuditHash(SECRET_A, b, 1).hash;
    expect(h1).not.toBe(h2);

    // Splicing target/detail across the old '|' boundary into a signed entry fails verification.
    const ev = recordAudit({ actor: "tester", action: "test", target: "alpha|beta", detail: "gamma" });
    g.__KAI_AUDIT_STORE__ = [{ ...ev, target: "alpha", detail: "beta|gamma" }];
    const res = verifyAuditChain();
    expect(res.valid).toBe(false);
    expect(res.brokenAt).toBe(0);
  });

  it("detects seq tampering, kid mismatch and entry reordering", () => {
    for (let i = 0; i < 4; i++) recordAudit({ actor: "u", action: "act", detail: String(i) });

    const saved = [...g.__KAI_AUDIT_STORE__!];
    g.__KAI_AUDIT_STORE__![1] = { ...saved[1], seq: 999 };
    expect(verifyAuditChain().valid).toBe(false);

    g.__KAI_AUDIT_STORE__ = [...saved];
    g.__KAI_AUDIT_STORE__![1] = { ...saved[1], kid: kidForSecret(SECRET_B) };
    expect(verifyAuditChain().valid).toBe(false);

    // Reorder two entries in the store
    g.__KAI_AUDIT_STORE__ = [saved[0], saved[2], saved[1], saved[3]];
    const reordered = verifyAuditChain();
    expect(reordered.valid).toBe(false);
    expect(reordered.reason).toMatch(/link broken/);

    // Mutate stored field value -> HMAC mismatch
    g.__KAI_AUDIT_STORE__ = [{ ...saved[0], action: "forged" }, ...saved.slice(1)];
    expect(verifyAuditChain().valid).toBe(false);
  });

  it("detects interior row deletion when untruncated", () => {
    for (let i = 0; i < 5; i++) recordAudit({ actor: "u", action: "act", detail: String(i) });
    g.__KAI_AUDIT_STORE__!.splice(2, 1);
    const res = verifyAuditChain();
    expect(res.valid).toBe(false);
    expect(res.truncated).toBe(false);
  });

  it("distinguishes legitimate cap eviction from window deletions after truncation", () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "5");
    for (let i = 0; i < 8; i++) recordAudit({ actor: "u", action: "act", detail: `e${i}` });

    const s = g.__KAI_AUDIT_STORE__!;
    expect(s).toHaveLength(5);
    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(true);
    // Legitimate cap eviction -> valid:true AND truncated:true honestly disclosed
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: true });

    // 1) Delete oldest retained row (tail of window) in memory -> caught by anchor
    s.splice(s.length - 1, 1);
    expect(verifyAuditChain().valid).toBe(false);
    expect(verifyAuditChain().reason).toBeTruthy();

    // 2) Fresh truncated window: delete interior row -> caught by linkage/seq
    resetAudit();
    for (let i = 0; i < 8; i++) recordAudit({ actor: "u", action: "act", detail: `e${i}` });
    g.__KAI_AUDIT_STORE__!.splice(2, 1);
    expect(verifyAuditChain().valid).toBe(false);

    // 3) Fresh truncated window: delete newest retained row (head of window) -> caught by head anchor
    resetAudit();
    for (let i = 0; i < 8; i++) recordAudit({ actor: "u", action: "act", detail: `e${i}` });
    g.__KAI_AUDIT_STORE__!.shift();
    expect(verifyAuditChain().valid).toBe(false);
  });

  it("survives audit key rotation via kid keyring and fails closed if old key removed", () => {
    recordAudit({ actor: "a", action: "act", detail: "before-rot" });
    recordAudit({ actor: "a", action: "act", detail: "before-rot-2" });

    vi.stubEnv("AUTH_SECRET", SECRET_B);
    expect(verifyAuditChain().valid).toBe(false); // old kid unknown

    vi.stubEnv("AUTH_SECRET_PREVIOUS", SECRET_A);
    const ev = recordAudit({ actor: "b", action: "act", detail: "after-rot" });
    expect(ev.kid).toBe(kidForSecret(SECRET_B));
    expect(ev.seq).toBe(3);
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: false });
  });

  it("records a new anchor on legitimate retention trim", () => {
    for (let i = 0; i < 5; i++) recordAudit({ actor: "u", action: "act" });
    // Backdate the two oldest rows (tail) past the 90-day retention window.
    const s = g.__KAI_AUDIT_STORE__!;
    s[s.length - 1].createdAt = Date.now() - 120 * 86_400_000;
    s[s.length - 2].createdAt = Date.now() - 110 * 86_400_000;
    // Backdated rows are about to be pruned; trimAudit drops them by createdAt before verify.
    expect(trimAudit()).toBe(2);
    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(true);
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: true });
  });

  it("verifies legacy HMACs across key rotation and never masks non-tail legacy gaps", () => {
    const makeLegacy = (id: string, prevHash: string): AuditEvent => {
      const base = {
        id, actorId: null, actor: "old", action: "legacy", target: "", detail: "", ip: null,
        createdAt: 1000, prevHash,
      };
      return { ...base, hash: computeLegacyAuditHash(SECRET_A, base) };
    };
    const l1 = makeLegacy("l1", "genesis");
    const l2 = makeLegacy("l2", l1.hash);

    vi.stubEnv("AUTH_SECRET", SECRET_B);
    g.__KAI_AUDIT_STORE__ = [l2, l1];
    expect(verifyAuditChain().valid).toBe(false);
    vi.stubEnv("AUTH_SECRET_PREVIOUS", SECRET_A);
    expect(verifyAuditChain().valid).toBe(true);

    // Even with truncated=true, a non-tail legacy row with missing predecessor is deletion
    const l3 = makeLegacy("l3", "f".repeat(64));
    g.__KAI_AUDIT_STORE__ = [l3, l2, l1];
    g.__KAI_AUDIT_TRUNCATED__ = true;
    expect(verifyAuditChain().valid).toBe(false);

    // Unknown hash format fails closed
    g.__KAI_AUDIT_STORE__ = [{ ...l1, hash: crypto.randomBytes(10).toString("hex") }];
    g.__KAI_AUDIT_TRUNCATED__ = false;
    expect(verifyAuditChain().valid).toBe(false);
  });
});
