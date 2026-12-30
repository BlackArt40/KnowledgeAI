// ---------------------------------------------------------------------------
// Hydration - loads data from PostgreSQL into in-memory stores on startup.
//
// This enables a "write-through cache" pattern:
//   - On boot: hydrate memory stores from DB (data survives restarts)
//   - On write: persist mutations to DB (see persist.ts)
//   - On read: always use fast in-memory stores (no async needed)
//
// When DB is not configured, hydration is a no-op (stores use seed data).
// ---------------------------------------------------------------------------

import { getDb } from "../prisma";
import { getGlobalSlot } from "../global-slot";
import { log } from "@/lib/observability/log";


// Coalesce concurrent first-request calls (the proxy fires
// ensureHydrated() fire-and-forget on every request) into a single in-flight
// hydration promise - the old code ran hydrateFromDb() N times in parallel,
// duplicating rows in the in-memory stores. Reset on settle so a failed
// hydration retries on the next request.

/** Whether hydration has been completed. */
export async function hydrateTeam(): Promise<{ team: number; members: number; audit: number }> {
  const db = await getDb();
  if (!db) return { team: 0, members: 0, audit: 0 };
  const store = getGlobalSlot<{
    team: { id: string; name: string; logoInitial: string; plan: string; createdAt: number };
    members: Map<string, unknown>;
    audit: unknown[];
    kbAccess: Map<string, string>;
    kbMemberRoles: Map<string, Record<string, string>>;
    seeded: boolean;
  }>("__KAI_TEAM_STORE__");
  if (!store) return { team: 0, members: 0, audit: 0 };
  try {
    const teamRow = await db.team.findUnique({ where: { id: "team_default" } });
    if (teamRow) {
      store.team = {
        id: teamRow.id,
        name: teamRow.name,
        logoInitial: teamRow.logoInitial ?? "K",
        plan: teamRow.plan ?? "专业版",
        createdAt: teamRow.createdAt.getTime(),
      };
      const ka = teamRow.kbAccess;
      if (ka && typeof ka === "object") {
        for (const [k, v] of Object.entries(ka as Record<string, string>)) store.kbAccess.set(k, v);
      }
      // Restore per-KB member role overrides (kbId -> email -> role) -
      // They used to be memory-only and vanished on restart (drift).
      const kmr = teamRow.kbMemberRoles;
      if (kmr && typeof kmr === "object") {
        // Convert legacy email-keyed overrides to canonical userId keys.
        const users = await db.user.findMany({});
        const emailToId = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));
        for (const [kbId, roles] of Object.entries(kmr)) {
          if (roles && typeof roles === "object") {
            const converted: Record<string, string> = {};
            for (const [key, role] of Object.entries(roles as Record<string, string>)) {
              const memberKey = key.includes("@") ? emailToId.get(key.toLowerCase()) ?? key : key;
              converted[memberKey] = role;
            }
            store.kbMemberRoles.set(kbId, converted);
          }
        }
      }
    }

    const members = await db.teamMember.findMany({
      where: { teamId: "team_default" },
      orderBy: { joinedAt: "desc" },
    });
    store.members.clear();
    for (const m of members) {
      const user = await db.user.findUnique({ where: { id: m.userId } });
      if (!user) continue;
      store.members.set(m.id, {
        id: m.id,
        userId: m.userId,
        name: user.name,
        email: user.email,
        role: String(m.role ?? "EDITOR").toLowerCase(),
        status: user.status === "BANNED" ? "suspended" : "active",
        lastActiveAt: user.lastLoginAt ? user.lastLoginAt.getTime() : user.createdAt.getTime(),
        joinedAt: m.joinedAt.getTime(),
      });
    }

    const audit = await db.auditLog.findMany({
      where: { teamId: "team_default" },
      orderBy: { createdAt: "desc" },
    });
    store.audit = audit.map((a) => ({
      id: a.id,
      actor: a.actor ?? "",
      action: a.action,
      target: a.target ?? "",
      detail: a.detail,
      createdAt: a.createdAt.getTime(),
    }));

    return { team: teamRow ? 1 : 0, members: members.length, audit: audit.length };
  } catch (err) {
    log.error({ err }, "[db] hydrateTeam error");
    return { team: 0, members: 0, audit: 0 };
  }
}

// ── Workspace hydration ────────────────────────────────────────────

/**
 * Merge DB workspace rows into __KAI_WORKSPACE_STORE__.
 *
 * Workspace.members now stores account userIds (`Workspace.memberIds` in
 * memory). Legacy rows that still hold emails are converted via the User table;
 * unknown legacy emails are dropped. Empty persisted lists keep the in-memory
 * bootstrap memberIds for ws_default so upgrades don't lose the demo tenant.
 * The ownerId is always ensured as a member.
 */

export async function hydrateWorkspace(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<Map<string, unknown>>("__KAI_WORKSPACE_STORE__");
  if (!store) return 0;
  try {
    const rows = await db.workspace.findMany({});
    const users = await db.user.findMany({});
    const emailToId = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));
    for (const w of rows) {
      const existing = store.get(w.id) as
        | { memberIds?: string[]; createdAt?: number }
        | undefined;
      const rawMembers = w.members ?? [];
      // Legacy rows stored emails in Workspace.members; convert to userIds.
      const ids = new Set<string>();
      for (const entry of rawMembers) {
        if (entry.includes("@")) {
          const id = emailToId.get(entry.toLowerCase());
          if (id) ids.add(id);
        } else if (entry) {
          ids.add(entry);
        }
      }
      const dbMemberIds = [...ids];
      // Prefer the persisted member list. Legacy rows created before the
      // column existed come back as [] - keep the in-memory seed for
      // ws_default in that case so existing installs don't lose their demo
      // membership (and their tenant resolution) after an upgrade.
      const memberIds = new Set(dbMemberIds.length > 0 ? dbMemberIds : existing?.memberIds ?? []);
      memberIds.add(w.ownerId);
      store.set(w.id, {
        id: w.id,
        name: w.name,
        plan: w.plan,
        ownerId: w.ownerId,
        brandColor: w.brandColor ?? "indigo",
        memberIds: [...memberIds],
        createdAt: existing?.createdAt ?? w.createdAt.getTime(),
      });
    }
    return rows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateWorkspace error");
    throw err;
  }
}

// ── Webhook subscription hydration ──────────────────────────────────

/**
 * Merge DB webhook subscription rows into __KAI_WEBHOOK_STORE__ so configured
 * endpoints + delivery state survive restarts. Subscriptions created in a
 * previous process land in the store; memory-only delivery records stay lost
 * (they are a short ring buffer by design).
 */
