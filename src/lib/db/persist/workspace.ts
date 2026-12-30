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

import type { Role } from "@prisma/client";
import { withFkRetry } from "./core";
import { log } from "@/lib/observability/log";

/**
 * Best-effort persistence helper. Deletes are idempotent, so a P2025 ("row not
 * found") is expected and ignored; every other failure is logged. Previously
 * these paths used `.catch((err) => bestEffort(err))`, which silently diverged memory from DB.
 */

export async function persistWorkspace(ws: {
  id: string;
  name: string;
  plan: string;
  ownerId: string;
  brandColor: string;
  /** Derived mirror of WorkspaceMember userIds; never written to DB. */
  memberIds?: string[];
  createdAt: number;
}): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    const data = {
      name: ws.name,
      plan: ws.plan,
      ownerId: ws.ownerId,
      brandColor: ws.brandColor,
      // C1: Workspace.members legacy string[] column is no longer written;
      // WorkspaceMember table is the membership authority.
      updatedAt: new Date(),
    };
    await db.workspace.upsert({
      where: { id: ws.id },
      update: data,
      create: { id: ws.id, ...data, createdAt: new Date(ws.createdAt) },
    });
    return true;
  } catch (err) {
    log.error({ err }, "[db] persistWorkspace error");
    return false;
  }
}

/** Delete a workspace row (管理员删号 / 清理测试租户).
 *
 *  先清 KbChunk（向量表无 FK，会残留），再删工作区；KB/文档/会话/任务都通过
 *  workspaceId 级联或上游路由已删除，这里只兜底 workspace 本身。
 *  Returns false on failure so callers delete memory only after the DB
 *  row is gone (previously fire-and-forget -> workspace resurrected). */
export async function deleteWorkspaceFromDb(workspaceId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    // KbChunk 没有指向 Workspace 的 FK，删租户前先按 KB 清掉向量行
    await db.$executeRawUnsafe?.(
      'DELETE FROM kb_chunks WHERE kb_id IN (SELECT id FROM "KnowledgeBase" WHERE "workspaceId" = $1)',
      workspaceId
    );
    await db.$executeRawUnsafe?.('DELETE FROM "Workspace" WHERE id = $1', workspaceId);
    return true;
  } catch (err) {
    log.error({ err }, "[db] deleteWorkspaceFromDb error");
    return false;
  }
}

/** Append an audit log entry. */


export interface WorkspaceMemberPersistRow {
  workspaceId: string;
  userId: string;
  role: string;
  joinedAt?: number;
}

/**
 * Upsert a WorkspaceMember row. Returns true on success (or when DB is off),
 * false on failure so callers keep durable state honest before mutating memory.
 * FK parent races (workspace/user row still in flight) retry via withFkRetry.
 */
export async function persistWorkspaceMember(
  row: WorkspaceMemberPersistRow
): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  const role = row.role.toUpperCase() as Role;
  const result = await withFkRetry(
    async () => {
      await db.workspaceMember.upsert({
        where: {
          workspaceId_userId: { workspaceId: row.workspaceId, userId: row.userId },
        },
        update: { role },
        create: {
          workspaceId: row.workspaceId,
          userId: row.userId,
          role,
          ...(row.joinedAt !== undefined ? { joinedAt: new Date(row.joinedAt) } : {}),
        },
      });
      return true as const;
    },
    "[db] persistWorkspaceMember error"
  );
  return result === true;
}

/** Batch persist WorkspaceMember rows; stops and returns false on first failure. */
export async function persistWorkspaceMembers(
  rows: WorkspaceMemberPersistRow[]
): Promise<boolean> {
  for (const row of rows) {
    if (!(await persistWorkspaceMember(row))) return false;
  }
  return true;
}

/** Delete a WorkspaceMember row (idempotent deleteMany). Returns false on DB error. */
export async function deleteWorkspaceMemberFromDb(
  workspaceId: string,
  userId: string
): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.workspaceMember.deleteMany({ where: { workspaceId, userId } });
    return true;
  } catch (err) {
    log.error({ err }, "[db] deleteWorkspaceMemberFromDb error");
    return false;
  }
}
