// P2-1: seed data is centralized under src/lib/seed (pure data modules) and
// demo seeds only run when no database is configured.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ dbEnabled: false }));
vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: () => state.dbEnabled,
  getDb: async () => null,
}));

import { DEMO_PASSWORD, DEMO_USERS } from "./users";
import { SEED_KB_ACCESS, SEED_KBS } from "./kb-data";
import { SEED_AUDIT, SEED_MEMBERS } from "./team";
import { seed, findUserByEmail } from "@/lib/auth/store";
import { getTeam, listMembers, getKbAccess, listAudit } from "@/lib/team/store";
import { getSubscription, listInvoices } from "@/lib/billing/store";
import { listAllKbs, listDocuments } from "@/lib/kb/store";

const globals = [
  "__KAI_USER_STORE__", "__KAI_TEAM_STORE__", "__KAI_BILLING_STORE__",
  "__KAI_KB_STORE__", "__KAI_WORKSPACE_STORE__", "__KAI_KG_STORE__",
];

beforeEach(() => {
  state.dbEnabled = false;
  for (const k of globals) delete (globalThis as Record<string, unknown>)[k];
});

describe("demo seed data (P2-1)", () => {
  it("users / KB access / team records are single-sourced and internally consistent", () => {
    expect(DEMO_USERS.map((u) => u.id)).toEqual(["usr_owner", "usr_admin", "usr_editor", "usr_viewer"]);
    expect(DEMO_PASSWORD).toBe("password123");
    expect(SEED_MEMBERS).toHaveLength(8);
    expect(SEED_AUDIT).toHaveLength(8);
    const kbIds = new Set(SEED_KBS.map((k) => k.id));
    expect(kbIds.size).toBe(SEED_KBS.length);
    for (const id of Object.keys(SEED_KB_ACCESS)) expect(kbIds.has(id)).toBe(true);
    expect(SEED_KB_ACCESS.kb_seed3).toBe("private");
    expect(SEED_KB_ACCESS.kb_seed4).toBe("edit");
  });

  it("skips every demo seed when DATABASE_URL / DB mode is enabled", () => {
    state.dbEnabled = true;
    seed();
    expect(findUserByEmail("owner@knowledgeai.dev")).toBeNull();
    expect(listMembers()).toHaveLength(0);
    expect(listAudit()).toHaveLength(0);
    expect(getKbAccess("kb_seed3", "财务报告")).toBe("view");
    expect(getTeam().name).toBe("KnowledgeAI 团队"); // structural default only
    expect(listAllKbs()).toHaveLength(0);
    // billing demo rows absent; fallback subscription is derived, no invoices
    expect(getSubscription("usr_owner").plan).toBe("free");
    expect(listInvoices("usr_owner")).toEqual([]);
  });

  it("seeds demo data in demo mode with explicit kbAccess keyed by seed KB id", () => {
    seed();
    expect(findUserByEmail("owner@knowledgeai.dev")?.id).toBe("usr_owner");
    expect(listMembers()).toHaveLength(8);
    expect(listAudit()).toHaveLength(8);
    expect(getKbAccess("kb_seed3", "财务报告")).toBe("private");
    expect(getKbAccess("kb_seed4", "运维手册")).toBe("edit");
    expect(getKbAccess("kb_seed6", "HR 政策")).toBe("private");
    expect(listAllKbs().some((kb) => kb.id === "kb_seed1")).toBe(true);
    expect(listDocuments("kb_seed1").length).toBeGreaterThan(0);
    expect(listInvoices("usr_owner")).toHaveLength(5);
  });
});
