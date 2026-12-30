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


import type { Prisma } from "@prisma/client";
import { getDb, isDbEnabled } from "../prisma";

import { log } from "@/lib/observability/log";

/**
 * Best-effort persistence helper. Deletes are idempotent, so a P2025 ("row not
 * found") is expected and ignored; every other failure is logged. Previously
 * these paths used `.catch((err) => bestEffort(err))`, which silently diverged memory from DB.
 */

export async function persistTask(task: {
  id: string;
  userId?: string;
  topic: string;
  kbId?: string;
  kbName?: string;
  outputFormat: string;
  status: string;
  report?: string;
  outline: string[];
  citations: unknown[];
  steps: unknown[];
  durationMs?: number;
  createdAt: number;
  shareConfig?: unknown;
  versions?: unknown;
  comments?: unknown;
  agents?: unknown[];
  maxSteps?: number;
  template?: string;
  workspaceId?: string;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      topic: task.topic,
      kbId: task.kbId ?? null,
      kbName: task.kbName ?? null,
      outputFormat: task.outputFormat,
      status: task.status,
      report: task.report ?? null,
      outline: task.outline,
      citations: task.citations as Prisma.InputJsonValue,
      steps: task.steps as Prisma.InputJsonValue,
      durationMs: task.durationMs ?? null,
      // Prisma 7 类型层拒绝裸 null 写入 Json? 字段，但原代码运行时传的就是 null（SQL NULL），
      // 这里仅做局部类型断言保留原落库值，不改为 Prisma.JsonNull。
      shareConfig: (task.shareConfig ?? null) as Prisma.InputJsonValue,
      versions: (task.versions ?? null) as Prisma.InputJsonValue,
      comments: (task.comments ?? null) as Prisma.InputJsonValue,
      agents: (task.agents ?? null) as Prisma.InputJsonValue,
      maxSteps: task.maxSteps ?? 5,
      template: task.template ?? null,
      workspaceId: task.workspaceId ?? "ws_default",
    };
    await db.agentTask.upsert({
      where: { id: task.id },
      update: data,
      create: { id: task.id, userId: task.userId as string, ...data, createdAt: new Date(task.createdAt) },
    });
  } catch (err) {
    log.error({ err }, "[db] persistTask error");
  }
}

/** Delete an agent task row (deleteTask used to only drop the
 *  in-memory entry, so deleted tasks resurrected after a restart).
 *  Returns false on failure so deleteTask can abort before removing
 *  the in-memory row; DB disabled / P2025 (already absent) count as success. */
export async function deleteAgentTaskFromDb(taskId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.agentTask.delete({ where: { id: taskId } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteAgentTaskFromDb error");
    return false;
  }
}

/** Delete all tasks for a user (account deletion). Returns false on failure
 *  (callers abort account deletion before touching memory). */
export async function deleteAgentTasksByUserFromDb(userId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.agentTask.deleteMany({ where: { userId } });
    return true;
  } catch (err) {
    log.error({ err }, "[db] deleteAgentTasksByUserFromDb error");
    return false;
  }
}

/** Persist an API key to DB. */

