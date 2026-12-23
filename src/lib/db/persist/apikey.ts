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

export async function persistApiKey(key: {
  id: string;
  userId: string;
  name: string;
  secret: string;
  prefix: string;
  scopes: string[];
  status: string;
  calls: number;
  lastUsed: number | null;
  expiresAt: number | null;
  createdAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      name: key.name,
      // 只写 `sha256$<hex>`（旧的 AES/明文兼容分支已于 2026-11-30 退役）。
      keyHash: key.secret,
      prefix: key.prefix,
      scopes: key.scopes,
      status: key.status,
      calls: key.calls,
      lastUsed: key.lastUsed ? new Date(key.lastUsed) : null,
      expiresAt: key.expiresAt ? new Date(key.expiresAt) : null,
    };
    await db.apiKey.upsert({
      where: { id: key.id },
      update: data,
      create: { id: key.id, userId: key.userId, ...data, createdAt: new Date(key.createdAt) },
    });
  } catch (err) {
    log.error({ err }, "[db] persistApiKey error");
  }
}

/** Delete an API key from DB (false on failure; P2025 counts as success). */
export async function deleteApiKeyFromDb(keyId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.apiKey.delete({ where: { id: keyId } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteApiKeyFromDb error");
    return false;
  }
}

// ── Chat: Conversations + Messages ───────────────────────────────────────

/** Persist a conversation (with messages) to DB. */

