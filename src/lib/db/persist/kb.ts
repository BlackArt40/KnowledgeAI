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

import { log } from "@/lib/obs/log";

/**
 * Best-effort persistence helper. Deletes are idempotent, so a P2025 ("row not
 * found") is expected and ignored; every other failure is logged. Previously
 * these paths used `.catch((err) => bestEffort(err))`, which silently diverged memory from DB.
 */
import { bestEffort, withFkRetry } from "./core";

export async function persistKb(kb: {
  id: string;
  name: string;
  desc: string;
  /** 2026-12-16: 展示字段此前只在内存里（createKb 接收但不落库），重启后水合
   *  只能回默认值。省略时不写该列，避免把已有值重置回默认。 */
  color?: string;
  initial?: string;
  ownerId: string;
  /** D1: the owning tenant - persisted so the boundary survives a restart. */
  workspaceId?: string;
  settings: object;
  /** P4-1: OCC 版本号。此前只存在内存，重启归 1 会让客户端旧 baseVersion 持续 409。 */
  version?: number;
  createdAt: number;
  updatedAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      name: kb.name,
      // desc 是应用侧字段名，落库走 `description` 列（`desc` 死列已在
      // 20261216100000_kb_display_fields 删除）。
      description: kb.desc,
      ...(kb.color !== undefined ? { color: kb.color } : {}),
      ...(kb.initial !== undefined ? { initial: kb.initial } : {}),
      ownerId: kb.ownerId,
      // D1: only write the column when the caller knows the tenant - keeps
      // pre-existing call sites (which omitted it) from resetting a row back
      // to the default workspace.
      ...(kb.workspaceId ? { workspaceId: kb.workspaceId } : {}),
      settings: kb.settings,
      ...(kb.version !== undefined ? { version: kb.version } : {}),
      updatedAt: new Date(kb.updatedAt),
    };
    await db.knowledgeBase.upsert({
      where: { id: kb.id },
      update: data,
      create: { id: kb.id, ...data, createdAt: new Date(kb.createdAt) },
    });
  } catch (err) {
    log.error({ err }, "[db] persistKb error");
  }
}

/** Delete a KB from DB. */


export async function deleteKbFromDb(kbId: string): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.knowledgeBase.delete({ where: { id: kbId } }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] deleteKbFromDb error");
  }
}

/** Prisma FK violation (P2003) - a referenced row does not exist yet. */


export async function persistDoc(doc: {
  id: string;
  kbId: string;
  name: string;
  type: string;
  size: number;
  status: string;
  progress: number;
  chunks: number;
  url?: string;
  content?: string;
  /** P4-2: view/edit/private override; undefined = inherit the KB. */
  access?: string;
  /** P3: body-edit counter + last editor. */
  version?: number;
  editedBy?: string;
  /** 2026-11-28: 向量缺失标记（跨 embedding 空间/向量后端故障时跳过写入）。 */
  vectorMissing?: boolean;
  uploadedAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  const data = {
    name: doc.name,
    type: doc.type,
    size: doc.size,
    status: doc.status,
    progress: doc.progress,
    chunks: doc.chunks,
    url: doc.url ?? null,
    content: doc.content ?? null,
    access: doc.access ?? null,
    version: doc.version ?? 1,
    editedBy: doc.editedBy ?? null,
    vectorMissing: doc.vectorMissing ?? false,
    updatedAt: new Date(),
  };
  const write = () =>
    db.kbDocument.upsert({
      where: { id: doc.id },
      update: data,
      create: { id: doc.id, kbId: doc.kbId, ...data, uploadedAt: new Date(doc.uploadedAt) },
    });

  // KB creation persists fire-and-forget, and the upload path can persist the
  // document before that write commits - the FK would reject it (P2003).
  await withFkRetry(write, "[db] persistDoc error");
}

/**
 * 批量持久化文档行（整库重建这类一次性改动 N 篇的场景）。
 *
 * 逐篇 upsert 是 N 次往返；这里包成一个事务，失败整体回滚，也不会出现
 * 「前 50 篇写进去了、后 50 篇没写」的中间态。
 */


export async function persistDocs(
  docs: Array<Parameters<typeof persistDoc>[0]>
): Promise<void> {
  if (!isDbEnabled() || docs.length === 0) return;
  const db = await getDb();
  if (!db) return;
  const row = (doc: Parameters<typeof persistDoc>[0]) => ({
    name: doc.name,
    type: doc.type,
    size: doc.size,
    status: doc.status,
    progress: doc.progress,
    chunks: doc.chunks,
    url: doc.url ?? null,
    content: doc.content ?? null,
    version: doc.version ?? 1,
    editedBy: doc.editedBy ?? null,
    vectorMissing: doc.vectorMissing ?? false,
    updatedAt: new Date(),
  });
  // 本地 PrismaClient 类型是精简 shim，$transaction 未声明 —— 取到就用事务
  // （整批回滚，不留中间态），取不到退化为并发 upsert
  const raw = db as unknown as {
    $transaction?: (ops: Promise<unknown>[]) => Promise<unknown>;
  };
  const ops = docs.map((doc) => {
    const data = row(doc);
    return db.kbDocument.upsert({
      where: { id: doc.id },
      update: data,
      create: { id: doc.id, kbId: doc.kbId, ...data, uploadedAt: new Date(doc.uploadedAt) },
    }) as unknown as Promise<unknown>;
  });

  try {
    if (raw.$transaction) await raw.$transaction(ops);
    else await Promise.all(ops);
  } catch (err) {
    // 与本模块其他写穿函数一致：失败只记日志，不打断请求路径
    log.error({ err, count: docs.length }, "[db] persistDocs error");
  }
}


/** Delete a document from DB. */


export async function deleteDocFromDb(docId: string): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.kbDocument.delete({ where: { id: docId } }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] deleteDocFromDb error");
  }
}

// ── 公开分享链接（2026-12-16） ────────────────────────────────────────────
// 语义与 Agent 报告 shareConfig 一致：expiresAt（undefined = 永久）、
// passwordHash（undefined = 无密码）、maxViews（undefined = 不限）、views。
// 一个 KB / 文档只保留一条有效链接：写入前清掉同对象下的其它 token，避免
// 重启水合出两条链接（DB 侧 kbId/docId 唯一索引兜底）。

/** Share row as the in-memory stores see it (epoch ms, not Date). */
export interface ShareRow {
  token: string;
  createdBy: string;
  createdAt: number;
  expiresAt?: number;
  passwordHash?: string;
  maxViews?: number;
  views: number;
}

export interface KbShareRow extends ShareRow {
  kbId: string;
}

export interface DocShareRow extends ShareRow {
  docId: string;
}

function shareColumns(row: ShareRow) {
  return {
    createdBy: row.createdBy,
    createdAt: new Date(row.createdAt),
    expiresAt: row.expiresAt === undefined ? null : new Date(row.expiresAt),
    passwordHash: row.passwordHash ?? null,
    maxViews: row.maxViews ?? null,
    views: row.views,
  };
}

/** Persist (or replace) the single active share link of a KB. */
export async function persistKbShare(row: KbShareRow): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = shareColumns(row);
    await db.kbShare.deleteMany({ where: { kbId: row.kbId, token: { not: row.token } } });
    await db.kbShare.upsert({
      where: { token: row.token },
      update: data,
      create: { token: row.token, kbId: row.kbId, ...data },
    });
  } catch (err) {
    log.error({ err }, "[db] persistKbShare error");
  }
}

/** Delete a KB share link from DB. */
export async function deleteKbShareFromDb(token: string): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.kbShare.delete({ where: { token } }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] deleteKbShareFromDb error");
  }
}

/** Persist (or replace) the single active share link of a document. */
export async function persistDocShare(row: DocShareRow): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = shareColumns(row);
    await db.docShare.deleteMany({ where: { docId: row.docId, token: { not: row.token } } });
    await db.docShare.upsert({
      where: { token: row.token },
      update: data,
      create: { token: row.token, docId: row.docId, ...data },
    });
  } catch (err) {
    log.error({ err }, "[db] persistDocShare error");
  }
}

/** Delete a document share link from DB. */
export async function deleteDocShareFromDb(token: string): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.docShare.delete({ where: { token } }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] deleteDocShareFromDb error");
  }
}

/** Persist an agent task to DB. */

