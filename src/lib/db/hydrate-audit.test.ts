// Regression test: hydrateAudit() must bound the in-memory store to
// AUDIT_MAX_ENTRIES and rebuild __KAI_AUDIT_TRUNCATED__ from DB on restart, so
// the oldest retained entry's prevHash pointing outside the loaded window is
// treated as truncation rather than a deleted row.

import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuthSecret } from "@/lib/secrets";
import { verifyAuditChain, type AuditEvent } from "@/lib/security/audit";
import { hydrateAudit } from "./hydrate/feeds";

vi.mock("@/lib/db/prisma", () => ({
  getDb: vi.fn(),
  isDbEnabled: vi.fn(() => true),
}));

import { getDb } from "./prisma";

const g = globalThis as unknown as {
  __KAI_AUDIT_STORE__?: AuditEvent[];
  __KAI_AUDIT_TRUNCATED__?: boolean;
};

function makeChain(length: number): AuditEvent[] {
  const secret = getAuthSecret("knowledgeai-dev-secret-change-me");
  const newestFirst: AuditEvent[] = [];
  let prevHash = "genesis";
  for (let i = 0; i < length; i++) {
    const base = {
      id: `aud_${i}`,
      actorId: "usr_1",
      actor: "tester",
      action: "test",
      target: "",
      detail: `entry ${i}`,
      ip: null,
      createdAt: 10_000 - i * 1000,
    };
    const hash = crypto.createHmac("sha256", secret)
      .update([prevHash, base.id, base.actorId, base.actor, base.action, base.target, base.detail, base.ip ?? "", String(base.createdAt)].join("|"))
      .digest("hex");
    newestFirst.unshift({ ...base, prevHash, hash });
    prevHash = hash;
  }
  return newestFirst;
}

function mockDbRows(rows: AuditEvent[]) {
  const findMany = vi.fn().mockImplementation(async (opts?: { take?: number }) =>
    rows
      .map((e) => ({
        ...e,
        createdAt: new Date(e.createdAt),
      }))
      .slice(0, opts?.take ?? rows.length)
  );
  vi.mocked(getDb).mockResolvedValue({ securityAudit: { findMany } } as never);
  return findMany;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_SECRET", "");
  g.__KAI_AUDIT_STORE__ = [];
  g.__KAI_AUDIT_TRUNCATED__ = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  g.__KAI_AUDIT_STORE__ = [];
  g.__KAI_AUDIT_TRUNCATED__ = false;
});

describe("hydrateAudit cap and truncation flag", () => {
  it("caps loaded rows at AUDIT_MAX_ENTRIES and marks truncation so tail prevHash passes", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "5");
    const chain = makeChain(8);
    const findMany = mockDbRows(chain);

    const count = await hydrateAudit();

    expect(count).toBe(5);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 6 }));
    expect(g.__KAI_AUDIT_STORE__?.map((e) => e.id)).toEqual(chain.slice(0, 5).map((e) => e.id));
    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(true);
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: true });
  });

  it("resets a stale truncated flag and loads all rows when under the cap", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "10");
    const chain = makeChain(3);
    mockDbRows(chain);
    g.__KAI_AUDIT_TRUNCATED__ = true;

    const count = await hydrateAudit();

    expect(count).toBe(3);
    expect(g.__KAI_AUDIT_STORE__).toHaveLength(3);
    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(false);
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: false });
  });

  it("still flags HMAC tampering inside the retained window after capped hydration", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "5");
    const chain = makeChain(8);
    chain[2] = { ...chain[2], detail: "tampered" };
    mockDbRows(chain);

    await hydrateAudit();

    expect(verifyAuditChain().valid).toBe(false);
  });
});
