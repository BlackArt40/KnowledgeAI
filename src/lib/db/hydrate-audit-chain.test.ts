import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuditWindowAnchor } from "@/lib/audit-chain";
import { recordAudit, verifyAuditChain, type AuditEvent } from "@/lib/security/audit";
import { hydrateAudit } from "./hydrate/feeds";

vi.mock("@/lib/db/prisma", () => ({
  getDb: vi.fn(),
  isDbEnabled: vi.fn(() => false), // recordAudit skips fire-and-forget DB writes
}));

import { getDb } from "./prisma";

const SECRET = "hydrate-audit-secret-0123456789abcdef";

const g = globalThis as unknown as {
  __KAI_AUDIT_STORE__?: AuditEvent[];
  __KAI_AUDIT_TRUNCATED__?: boolean;
};

function buildDbRows(count: number): AuditEvent[] {
  g.__KAI_AUDIT_STORE__ = [];
  const persisted: AuditEvent[] = [];
  // Capture returned events (every DB insert), independent of the memory cap.
  for (let i = 0; i < count; i++) persisted.unshift(recordAudit({ actor: "u", action: "act", detail: `row-${i}` }));
  return persisted;
}

function mockDb(rows: AuditEvent[]) {
  const dbState = rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt) }));
  const findMany = vi.fn(async (opts?: { take?: number }) =>
    dbState.slice(0, opts?.take ?? dbState.length)
  );
  vi.mocked(getDb).mockResolvedValue({ securityAudit: { findMany } } as never);
  return dbState;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.stubEnv("AUTH_SECRET_PREVIOUS", "");
  g.__KAI_AUDIT_STORE__ = [];
  g.__KAI_AUDIT_TRUNCATED__ = false;
  setAuditWindowAnchor(null);
});

afterEach(() => {
  g.__KAI_AUDIT_STORE__ = [];
  g.__KAI_AUDIT_TRUNCATED__ = false;
  setAuditWindowAnchor(null);
  vi.unstubAllEnvs();
});

describe("hydrateAudit v2 chain anchor & DB window-deletion detection", () => {
  it("hydrates a capped v2 window validly even with identical createdAt ties", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "5");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    let rows: AuditEvent[];
    try {
      rows = buildDbRows(8);
    } finally {
      nowSpy.mockRestore();
    }
    mockDb(rows);

    const count = await hydrateAudit();

    expect(count).toBe(5);
    expect(g.__KAI_AUDIT_STORE__!.map((e) => e.seq)).toEqual([8, 7, 6, 5, 4]);
    expect(g.__KAI_AUDIT_STORE__![0].kid).toBeTruthy();
    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: true });
  });

  it("flags deletion of an interior row from DB after reload despite truncation flag", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "5");
    const rows = buildDbRows(8);
    const dbState = mockDb(rows);
    // Delete seq 6 (index 2 in newest-first chain) directly in DB, then hydrate.
    const idx = dbState.findIndex((r) => r.id === rows[2].id);
    dbState.splice(idx, 1);

    await hydrateAudit();

    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(true);
    expect(verifyAuditChain().valid).toBe(false);
  });

  it("flags deletion of the oldest retained row from DB after reload (boundary witness)", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "5");
    const rows = buildDbRows(8);
    const dbState = mockDb(rows);
    // Delete seq 4 (5th newest, the tail of the original retained window).
    const idx = dbState.findIndex((r) => r.id === rows[4].id);
    dbState.splice(idx, 1);

    await hydrateAudit();

    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(true);
    const res = verifyAuditChain();
    expect(res.valid).toBe(false);
    expect(res.reason).toBeTruthy();
  });

  it("flags oldest-row deletion from a small untruncated DB chain", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "10");
    const rows = buildDbRows(4);
    const dbState = mockDb(rows);
    // Oldest row (seq 1) deleted out-of-band in DB; window tail no longer reaches GENESIS.
    const oldest = rows[3];
    dbState.splice(dbState.findIndex((r) => r.id === oldest.id), 1);

    await hydrateAudit();

    expect(g.__KAI_AUDIT_TRUNCATED__).toBe(false);
    expect(verifyAuditChain().valid).toBe(false);
  });

  it("loads an untruncated complete v2 chain validly", async () => {
    vi.stubEnv("AUDIT_MAX_ENTRIES", "10");
    mockDb(buildDbRows(4));

    await hydrateAudit();

    expect(verifyAuditChain()).toEqual({ valid: true, brokenAt: -1, truncated: false });
  });
});
