// ---------------------------------------------------------------------------
// 公开分享链接水合（2026-12-16）
//
// KB / 文档分享链接此前只挂在 globalThis 的 Map 里，进程重启后全部失效
// （公开页直接 404）。两张表把链接（含密码哈希 / 过期时间 / 剩余次数 / 计数）
// 变成可恢复状态，语义与 Agent 报告 shareConfig 对齐。
// ---------------------------------------------------------------------------

import { getDb } from "../prisma";
import { log } from "@/lib/obs/log";
import type { PrismaKbShare, PrismaDocShareRow } from "../types";
import type { KbShare } from "@/lib/kb/kb-share";
import type { DocShare } from "@/lib/kb/doc-share";

interface ShareColumns {
  token: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date | null;
  passwordHash: string | null;
  maxViews: number | null;
  views: number;
}

/** 列 → 内存形状：时间统一回 epoch ms，可空字段用 undefined 表示「未设置」。 */
function toShareColumns(row: ShareColumns) {
  return {
    token: row.token,
    createdBy: row.createdBy,
    createdAt: row.createdAt.getTime(),
    expiresAt: row.expiresAt ? row.expiresAt.getTime() : undefined,
    passwordHash: row.passwordHash ?? undefined,
    maxViews: row.maxViews ?? undefined,
    views: row.views ?? 0,
  };
}

/** Merge KB share rows into __KAI_KB_SHARE_STORE__（token -> share）。 */
export async function hydrateKbShares(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const g = globalThis as unknown as { __KAI_KB_SHARE_STORE__?: Map<string, KbShare> };
  if (!g.__KAI_KB_SHARE_STORE__) g.__KAI_KB_SHARE_STORE__ = new Map();
  const store = g.__KAI_KB_SHARE_STORE__;
  try {
    const rows = await db.kbShare.findMany({});
    for (const row of rows as PrismaKbShare[]) {
      store.set(row.token, { ...toShareColumns(row), kbId: row.kbId });
    }
    return rows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateKbShares error");
    // P1-10: 传播出去让下一次请求重试，而不是留下一个「半水合」的进程。
    throw err;
  }
}

/** Merge document share rows into __KAI_DOC_SHARE_STORE__（token -> share）。 */
export async function hydrateDocShares(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const g = globalThis as unknown as { __KAI_DOC_SHARE_STORE__?: Map<string, DocShare> };
  if (!g.__KAI_DOC_SHARE_STORE__) g.__KAI_DOC_SHARE_STORE__ = new Map();
  const store = g.__KAI_DOC_SHARE_STORE__;
  try {
    const rows = await db.docShare.findMany({});
    for (const row of rows as PrismaDocShareRow[]) {
      store.set(row.token, { ...toShareColumns(row), docId: row.docId });
    }
    return rows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateDocShares error");
    throw err;
  }
}
