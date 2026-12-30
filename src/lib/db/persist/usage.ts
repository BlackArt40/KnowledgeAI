// ---------------------------------------------------------------------------
// Persistence - write-through layer that syncs in-memory store mutations
// to PostgreSQL.
//
// Each function is a fire-and-forget async operation:
//   - If DB is enabled: writes to Prisma (errors logged, not thrown)
//   - If DB is not configured: no-op
//
// The in-memory store remains the source of truth for reads (ADR-0001). The DB
// is the recovery copy that survives restarts; multi-instance shared reads still
// need a separate evolution per that ADR.
// ---------------------------------------------------------------------------


import { getDb, isDbEnabled } from "../prisma";

import { log } from "@/lib/observability/log";

/**
 * Best-effort persistence helper. Deletes are idempotent, so a P2025 ("row not
 * found") is expected and ignored; every other failure is logged. Previously
 * these paths used `.catch((err) => bestEffort(err))`, which silently diverged memory from DB.
 */
import { todayUtcDate } from "./core";

// ── Usage metering (workspace, daily) ────────────────────────────────────


export async function bumpWorkspaceUsage(
  workspaceId: string,
  kind: "qa" | "agent"
): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const day = todayUtcDate();
    await db.usageDaily.upsert({
      where: { workspaceId_day: { workspaceId, day } },
      // Prisma BigInt fields require bigint literals (a plain number throws).
      update: kind === "qa"
        ? { qaCount: { increment: BigInt(1) } }
        : { agentCount: { increment: BigInt(1) } },
      create: {
        workspaceId,
        day,
        qaCount: kind === "qa" ? BigInt(1) : BigInt(0),
        agentCount: kind === "agent" ? BigInt(1) : BigInt(0),
      },
    });
  } catch (err) {
    log.error({ err }, "[db] bumpWorkspaceUsage error");
  }
}

/** Atomically bump a user's daily QA/API or Agent counter. */


export async function bumpUserUsage(
  userId: string,
  kind: "qa" | "agent"
): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const day = todayUtcDate();
    await db.userUsageDaily.upsert({
      where: { userId_day: { userId, day } },
      update: kind === "qa"
        ? { qaCount: { increment: BigInt(1) }, apiCount: { increment: BigInt(1) } }
        : { agentCount: { increment: BigInt(1) } },
      create: {
        userId,
        day,
        qaCount: kind === "qa" ? BigInt(1) : BigInt(0),
        apiCount: kind === "qa" ? BigInt(1) : BigInt(0),
        agentCount: kind === "agent" ? BigInt(1) : BigInt(0),
      },
    });
  } catch (err) {
    log.error({ err }, "[db] bumpUserUsage error");
  }
}

/** Delete all usage rows for a user (account deletion). */
export async function deleteUsageDataFromDb(userId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.userUsageDaily.deleteMany({ where: { userId } });
    return true;
  } catch (err) {
    log.error({ err }, "[db] deleteUsageDataFromDb error");
    return false;
  }
}
