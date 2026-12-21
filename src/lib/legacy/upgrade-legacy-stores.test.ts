// P2-2: centralized legacy store upgrades (shape guards + row field backfills).
import { afterEach, describe, expect, it } from "vitest";
import { upgradeLegacyStores } from "./upgrade-legacy-stores";

const g = globalThis as Record<string, unknown>;
const keys = [
  "__KAI_KB_STORE__", "__KAI_TEAM_STORE__", "__KAI_SECURITY_STORE__",
  "__KAI_BILLING_STORE__", "__KAI_NOTIF_STORE__",
];

afterEach(() => {
  for (const k of keys) delete g[k];
});

describe("upgradeLegacyStores (P2-2)", () => {
  it("backfills legacy KnowledgeBase rows (ownerId/version/workspaceId)", () => {
    const oldRow: Record<string, unknown> = { id: "kb_old", name: "旧库" };
    const complete: Record<string, unknown> = { id: "kb_new", ownerId: "usr_admin", version: 3, workspaceId: "ws_x" };
    g.__KAI_KB_STORE__ = { kbs: new Map<string, Record<string, unknown>>([["kb_old", oldRow], ["kb_new", complete]]), docs: new Map(), seeded: true };
    upgradeLegacyStores();
    expect(oldRow).toMatchObject({ ownerId: "usr_owner", version: 1, workspaceId: "ws_default" });
    expect(complete).toMatchObject({ ownerId: "usr_admin", version: 3, workspaceId: "ws_x" });
  });

  it("adds missing team kbMemberRoles map (P4-2)", () => {
    g.__KAI_TEAM_STORE__ = { team: {}, members: new Map(), audit: [], kbAccess: new Map(), seeded: true };
    upgradeLegacyStores();
    const team = g.__KAI_TEAM_STORE__ as { kbMemberRoles: unknown };
    expect(team.kbMemberRoles).toBeInstanceOf(Map);
  });

  it("drops pre-authVersion-2 security demo sessions and stamps authVersion=2", () => {
    const legacy = { seeded: true, sessions: [{ id: "s1" }], loginHistory: [{ id: "l1" }], twoFactor: {} };
    const current = { seeded: true, authVersion: 2, sessions: [{ id: "s2" }], loginHistory: [{ id: "l2" }], twoFactor: {} };
    g.__KAI_SECURITY_STORE__ = { byUser: new Map([["u1", legacy], ["u2", current]]) };
    upgradeLegacyStores();
    expect(legacy).toMatchObject({ authVersion: 2, sessions: [], loginHistory: [] });
    expect(current.sessions).toHaveLength(1);
  });

  it("replaces obsolete billing / notifications singleton shapes", () => {
    g.__KAI_BILLING_STORE__ = { orders: new Map(), seeded: true }; // pre-per-user maps
    g.__KAI_NOTIF_STORE__ = { prefsByUser: new Map() }; // missing seededUsers
    upgradeLegacyStores();
    const billing = g.__KAI_BILLING_STORE__ as { subscriptionsByUser?: unknown };
    const notif = g.__KAI_NOTIF_STORE__ as { seededUsers?: Set<string> };
    expect(billing.subscriptionsByUser).toBeInstanceOf(Map);
    expect(notif.seededUsers).toBeInstanceOf(Set);
  });

  it("is idempotent and tolerates missing stores", () => {
    expect(() => upgradeLegacyStores()).not.toThrow();
    g.__KAI_KB_STORE__ = { kbs: new Map(), docs: new Map(), seeded: true };
    expect(() => { upgradeLegacyStores(); upgradeLegacyStores(); }).not.toThrow();
  });
});
