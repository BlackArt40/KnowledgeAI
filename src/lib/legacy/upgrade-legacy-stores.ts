// ---------------------------------------------------------------------------
// P2-2: centralized legacy in-memory store upgrades.
//
// All runtime backfills for rows/singletons created by older revisions live in
// this single entry point (`upgradeLegacyStores()`), called lazily from the
// store accessors after their singleton is created. Each block cites the
// historical revision so the whole module can be removed together once the
// corresponding legacy data has aged out / migrated:
//
//   1. Shape guards (HMR / pre-2026-10 singleton shapes)
//      - billing   : pre per-user-map singleton (no `subscriptionsByUser`)
//      - security  : old store without `byUser` map
//      - notifications: old store without `seededUsers` set
//   2. Security per-user `authVersion < 2` (pre-2026-10 demo sessions)
//      - older revisions seeded fake login sessions/history; drop them once
//        so only real records remain (same migration `stateFor` used to do).
//   3. Team `kbMemberRoles` map (P4-2, 2026-09)
//      - stores created before per-KB member role overrides lack the Map.
//   4. KnowledgeBase fields (P4-1 2026-09 ownerId/version; P4-3 2026-09 workspaceId)
//      - rows created before optimistic concurrency / tenant scoping.
//
// Keep the checks idempotent: they run on every store accessor call and must
// not allocate/clobber when already upgraded.
// ---------------------------------------------------------------------------
import {
  createEmptyBillingStore,
  createEmptyNotificationStore,
  createEmptySecurityStore,
} from "@/lib/db/store-factories";
// Mirrors DEFAULT_WORKSPACE_ID from workspace/store without creating a module
// edge back to workspace (security -> legacy -> workspace would form a cycle
// with workspace -> security). Kept as a local literal for the legacy backfill.
const DEFAULT_WORKSPACE_ID = "ws_default";

interface LooseRecord {
  [key: string]: unknown;
}

function asRecord(v: unknown): LooseRecord | null {
  return v && typeof v === "object" ? (v as LooseRecord) : null;
}

/** Apply every legacy store upgrade (idempotent; see file header for versions). */
export function upgradeLegacyStores(): void {
  const g = globalThis as unknown as LooseRecord;

  // ── 1. Shape guards (obsolete singleton shapes) ──────────────────────────
  const billing = asRecord(g.__KAI_BILLING_STORE__);
  if (billing && !billing.subscriptionsByUser) {
    g.__KAI_BILLING_STORE__ = createEmptyBillingStore();
  }

  const security = asRecord(g.__KAI_SECURITY_STORE__);
  if (security && !security.byUser) {
    g.__KAI_SECURITY_STORE__ = createEmptySecurityStore();
  }

  const notif = asRecord(g.__KAI_NOTIF_STORE__);
  if (notif && !notif.seededUsers) {
    g.__KAI_NOTIF_STORE__ = createEmptyNotificationStore();
  }

  // ── 2. Security per-user authVersion < 2 (pre-2026-10) ───────────────────
  const secAfterReset = asRecord(g.__KAI_SECURITY_STORE__);
  const byUser = secAfterReset?.byUser;
  if (byUser instanceof Map) {
    for (const st of byUser.values()) {
      const state = asRecord(st);
      if (!state || state.authVersion === 2) continue;
      if ("sessions" in state) state.sessions = [];
      if ("loginHistory" in state) state.loginHistory = [];
      state.authVersion = 2;
    }
  }

  // ── 3. Team per-KB member roles map (P4-2) ───────────────────────────────
  const team = asRecord(g.__KAI_TEAM_STORE__);
  if (team && !team.kbMemberRoles) {
    team.kbMemberRoles = new Map();
  }

  // ── 4. KnowledgeBase backfills (P4-1 ownerId/version, P4-3 workspaceId) ──
  const kbStore = asRecord(g.__KAI_KB_STORE__);
  const kbs = kbStore?.kbs;
  if (kbs instanceof Map) {
    for (const kb of kbs.values()) {
      const row = asRecord(kb);
      if (!row) continue;
      if (!row.ownerId) row.ownerId = "usr_owner";
      if (typeof row.version !== "number") row.version = 1;
      if (!row.workspaceId) row.workspaceId = DEFAULT_WORKSPACE_ID;
    }
  }
}
