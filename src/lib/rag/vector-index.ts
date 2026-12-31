// ---------------------------------------------------------------------------
// Vector Store - factory + public API.
//
// Selects the active VectorStore implementation based on VECTOR_STORE env var:
//   "memory"   (default) -> MemoryVectorStore  (in-memory, demo mode)
//   "pgvector"           -> PgVectorStore      (PostgreSQL + pgvector)
//
// All operations are async to support both sync (memory) and async (DB) backends.
// ---------------------------------------------------------------------------

import { embed } from "@/lib/llm/embeddings";
import { MemoryVectorStore } from "./vector-index-memory";
import { PgVectorStore } from "./vector-index-pgvector";
import { clearBM25Doc, clearBM25Kb } from "./bm25";
import type { VectorStore } from "./vector-index-interface";
import type { Prisma } from "@prisma/client";
import type { KnowledgeBase, KbSettings } from "@/lib/kb/types";
import { getDb, isDbEnabled } from "@/lib/db/prisma";
import { persistKb } from "@/lib/db/persist";
import { getGlobalSlot } from "@/lib/db/global-slot";
import { log } from "@/lib/observability/log";

let _instance: VectorStore | null = null;

function getStore(): VectorStore {
  if (_instance) return _instance;
  const backend = process.env.VECTOR_STORE || "memory";
  switch (backend) {
    case "pgvector":
      _instance = new PgVectorStore();
      break;
    case "memory":
    default:
      _instance = new MemoryVectorStore();
      break;
  }
  if (backend !== "memory") {
    log.info(`[rag] Vector store: ${backend}`);
  }
  return _instance;
}

// ── Embedding helper (used by indexChunks callers) ───────────────────────

async function embedBatchSafe(texts: string[]): Promise<Float32Array[]> {
  try {
    const { embedBatch } = await import("@/lib/llm/provider");
    return await embedBatch(texts);
  } catch {
    return texts.map((t) => embed(t));
  }
}

/** Model name reported by the provider config, for diagnostics only. */
async function embeddingModelLabel(): Promise<string> {
  try {
    const { embeddingModel } = await import("@/lib/llm/provider");
    return await embeddingModel();
  } catch {
    return "local";
  }
}

// ── Embedding space per KB ───────────────────────────────────────────────
//
// 检索侧的 query 向量与索引侧的 chunk 向量必须来自同一个向量空间。以前两条
// 路径各自 catch 降级到本地 hash 向量（2048 维），所以 LLM 调用一旦抖动就会把
// 两种空间的向量混进同一个 KB：pgvector 会因维度不匹配直接报 SQL 错，memory
// 后端则退化成随机召回，而且污染是持久的（只有重建索引能修）。
//
// 这里给每个 KB 记录“首次建索引时的向量维度”，维度不同即视为跨空间：
//   - 索引侧：跳过向量写入（BM25 照常），不污染已有索引；
//   - 检索侧：跳过向量召回，只用 BM25（见 retriever.ts）。
// 维度是最强的可观测信号：本地 hash 固定 2048，主流 LLM embedding 为
// 1024 / 1536 / 3072，降级必然改变维度。模型名只写进记录供排错，不参与比较
// （同名模型换 baseUrl 的极端情况无法从向量维度上区分）。

export interface KbEmbeddingSpace {
  /** 建索引时实际产出的向量维度（空间指纹）。 */
  dim: number;
  /** 当时的 embedding 模型名（仅诊断用）。 */
  model: string;
  at: number;
}

declare global {
  var __KAI_KB_EMBED_SPACE__: Map<string, KbEmbeddingSpace> | undefined;
}

function spaces(): Map<string, KbEmbeddingSpace> {
  if (!globalThis.__KAI_KB_EMBED_SPACE__) globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
  return globalThis.__KAI_KB_EMBED_SPACE__;
}

/** The embedding space a KB's vectors were built in, or undefined if unknown. */
export function getKbEmbeddingSpace(kbId: string): KbEmbeddingSpace | undefined {
  return spaces().get(kbId);
}

/** Forget a KB's embedding space (call after clearing its vectors). */
function clearKbEmbeddingSpace(kbId: string): void {
  spaces().delete(kbId);
}

function isValidSpace(raw: unknown): raw is KbEmbeddingSpace {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Record<string, unknown>;
  return typeof s.dim === "number" && Number.isFinite(s.dim) && s.dim > 0 && typeof s.model === "string";
}

/** Read KB entry from the raw global slot WITHOUT triggering demo seedKbStore(). */
function kbFromMemory(kbId: string): KnowledgeBase | undefined {
  const store = getGlobalSlot<{ kbs?: Map<string, KnowledgeBase> }>("__KAI_KB_STORE__");
  return store?.kbs?.get(kbId);
}

/**
 * Resolve a KB's embedding space across restarts:
 *   1. in-process cache (`__KAI_KB_EMBED_SPACE__`);
 *   2. in-memory KB `settings.embeddingSpace` (persisted settings already merged);
 *   3. DB `KnowledgeBase.settings.embeddingSpace` — hydrateKb only picks the
 *      user-facing settings keys into memory, so on cold boot we read the raw
 *      settings JSON column and re-attach it to the in-memory KB (read-only, no DB write).
 */
export async function resolveKbEmbeddingSpace(kbId: string): Promise<KbEmbeddingSpace | undefined> {
  const cached = spaces().get(kbId);
  if (cached) return cached;

  const kb = kbFromMemory(kbId);
  const fromSettings = kb?.settings?.embeddingSpace;
  if (isValidSpace(fromSettings)) {
    spaces().set(kbId, fromSettings);
    return fromSettings;
  }

  if (!isDbEnabled()) return undefined;
  try {
    const db = await getDb();
    if (!db) return undefined;
    const row = await db.knowledgeBase.findUnique({ where: { id: kbId }, select: { settings: true } });
    const raw = (row?.settings as Record<string, unknown> | null)?.embeddingSpace;
    if (isValidSpace(raw)) {
      const space: KbEmbeddingSpace = {
        dim: raw.dim,
        model: raw.model,
        at: typeof raw.at === "number" ? raw.at : 0,
      };
      spaces().set(kbId, space);
      if (kb) kb.settings = { ...kb.settings, embeddingSpace: space };
      return space;
    }
  } catch (err) {
    log.warn({ err, kbId }, "[rag] failed to load persisted KB embedding space from DB");
  }
  return undefined;
}

/** Persist the space marker into KnowledgeBase.settings (write-through to DB).
 *  Skips the DB write when the same space is already recorded in KB settings. */
async function persistSpaceToKbSettings(kbId: string, space: KbEmbeddingSpace): Promise<void> {
  const kb = kbFromMemory(kbId);
  if (!kb) return;
  const prev = kb.settings.embeddingSpace;
  kb.settings = { ...kb.settings, embeddingSpace: space };
  if (prev?.dim === space.dim && prev?.model === space.model) return;
  await persistKb(kb);
}

/** Strip embeddingSpace from persisted settings (clearKb / reindex reset).
 *  Uses updateMany (never upsert) so the KB-delete path's already-deleted row is
 *  never resurrected. */
async function clearSpaceInKbSettings(kbId: string): Promise<void> {
  const kb = kbFromMemory(kbId);
  if (kb) {
    const settings: KbSettings = { ...kb.settings };
    delete settings.embeddingSpace;
    kb.settings = settings;
  }
  if (!isDbEnabled()) return;
  try {
    const db = await getDb();
    if (!db) return;
    let nextSettings: Record<string, unknown>;
    if (kb) {
      nextSettings = { ...(kb.settings as unknown as Record<string, unknown>) };
    } else {
      const row = await db.knowledgeBase.findUnique({ where: { id: kbId }, select: { settings: true } });
      if (!row) return;
      nextSettings = { ...((row.settings as Record<string, unknown>) ?? {}) };
    }
    delete nextSettings.embeddingSpace;
    await db.knowledgeBase.updateMany({
      where: { id: kbId },
      data: { settings: nextSettings as Prisma.InputJsonValue },
    });
  } catch (err) {
    log.warn({ err, kbId }, "[rag] failed to clear KB embedding space in DB settings");
  }
}

export interface IndexChunksResult {
  /** true = 向量已写入；false = 因跨空间跳过（或没有可索引内容）。 */
  indexed: boolean;
  dim: number;
  skipped?: "space-mismatch" | "empty";
}

// ── Public API (async, delegates to active implementation) ───────────────

/**
 * Index document chunks into the per-KB vector store.
 * Embeds the chunks (LLM if configured, else local hash) and stores them.
 *
 * 跨向量空间时**不写入**：同一 KB 里混入两种维度的向量会让检索永久失真
 * （pgvector 直接报维度错误）。返回 `skipped: "space-mismatch"` 由调用方
 * 记日志；BM25 索引不经过这里，所以文档仍然可被关键词检索到。
 */
export async function indexChunks(
  kbId: string,
  docId: string,
  docName: string,
  chunks: string[]
): Promise<IndexChunksResult> {
  const vectors = await embedBatchSafe(chunks);
  const dim = vectors[0]?.length ?? 0;
  if (dim === 0) return { indexed: false, dim: 0, skipped: "empty" };

  const known = await resolveKbEmbeddingSpace(kbId);
  if (known && known.dim !== dim) {
    log.warn(
      `[rag] skip vector index for kb=${kbId}: 向量空间不一致（已建索引 dim=${known.dim} model=${known.model}，` +
        `本次 dim=${dim} model=${await embeddingModelLabel()}）。为保证检索一致性已跳过向量写入，` +
        `该知识库检索暂走关键词（BM25）；embedding 恢复后请重建索引。`
    );
    return { indexed: false, dim, skipped: "space-mismatch" };
  }

  await getStore().indexChunks(kbId, docId, docName, chunks, vectors);
  const space: KbEmbeddingSpace = { dim, model: await embeddingModelLabel(), at: Date.now() };
  spaces().set(kbId, space);
  await persistSpaceToKbSettings(kbId, space);
  return { indexed: true, dim };
}

/** Remove all chunks for a specific document (vector + BM25). */
export async function clearDoc(kbId: string, docId: string): Promise<void> {
  await getStore().clearDoc(kbId, docId);
  clearBM25Doc(kbId, docId);
}

/** Remove all chunks for an entire KB (vector + BM25 + embedding-space record). */
export async function clearKb(kbId: string): Promise<void> {
  await getStore().clearKb(kbId);
  clearBM25Kb(kbId);
  // 清空后允许用新的 embedding 模型重建索引，否则记录会一直拦住写入。
  clearKbEmbeddingSpace(kbId);
  await clearSpaceInKbSettings(kbId);
}

/** Search for top-K similar chunks given a query vector (optionally filtered by visible docs). */
export async function search(
  kbId: string,
  queryVec: Float32Array,
  topK: number,
  visibleDocIds?: ReadonlySet<string>
) {
  return getStore().search(kbId, queryVec, topK, visibleDocIds);
}

/** Count chunks in a KB. */
export async function chunkCount(kbId: string): Promise<number> {
  return getStore().chunkCount(kbId);
}
