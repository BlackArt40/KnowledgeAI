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
import { log } from "@/lib/observability/log";
import { fetchAllByKeyset } from "./paginate";


// Coalesce concurrent first-request calls (the proxy fires
// ensureHydrated() fire-and-forget on every request) into a single in-flight
// hydration promise - the old code ran hydrateFromDb() N times in parallel,
// duplicating rows in the in-memory stores. Reset on settle so a failed
// hydration retries on the next request.

// ── On-demand single-row hydration (cross-process consistency) ──────────
//
// The worker process hydrates its in-memory stores once at boot. Rows
// created afterwards by the web process (uploads, agent runs, webhook
// subscriptions) reach the DB via fire-and-forget persist - a separate
// worker would report "Document/Task/Subscription not found" for anything
// created after boot. Queue handlers call these before handling; BullMQ
// retries (attempts: 3) cover the persist race window.

export async function hydrateInviteReservations(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  try {
    const where = { expiresAt: { gt: new Date() } };
    // 拆环：动态 import 领域 store（db 不再静态依赖领域 store）。
    const { hydrateInviteReservation } = await import("@/lib/team/invite-seats");
    return await fetchAllByKeyset(
      (args) => db.teamInviteReservation.findMany(args as Parameters<typeof db.teamInviteReservation.findMany>[0]),
      {
        where,
        onBatch: (rows) => {
          for (const row of rows) {
            hydrateInviteReservation({
              workspaceId: row.workspaceId,
              email: row.email,
              role: row.role.toLowerCase(),
              expiresAt: row.expiresAt.getTime(),
            });
          }
        },
      }
    );
  } catch (err) {
    log.error({ err }, "[db] hydrateInviteReservations error");
    throw err;
  }
}
