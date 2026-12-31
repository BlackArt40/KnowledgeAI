import { chunkText, smartChunk } from "./chunker";
import { indexChunks, clearDoc } from "./vector-index";
import { indexBM25, clearBM25Doc } from "./bm25";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

// Parent-child chunk mapping: chunkKey -> parentText.
// Stored in-memory (same pattern as other globalThis stores). Used by the
// retriever to expand small child chunks into their larger parent context.
interface ParentMapStore {
  map: Map<string, string>;
}
function getParentStore(): ParentMapStore {
  const g = globalThis as unknown as { __KAI_PARENT_MAP__?: ParentMapStore };
  if (!g.__KAI_PARENT_MAP__) g.__KAI_PARENT_MAP__ = { map: new Map() };
  return g.__KAI_PARENT_MAP__;
}

export function getParentText(kbId: string, docId: string, chunkIndex: number): string | null {
  return getParentStore().map.get(`${kbId}:${docId}:${chunkIndex}`) ?? null;
}

function clearParentMap(kbId: string, docId: string): void {
  const store = getParentStore();
  const prefix = `${kbId}:${docId}:`;
  for (const key of [...store.map.keys()]) {
    if (key.startsWith(prefix)) store.map.delete(key);
  }
}

export interface IndexDocumentResult {
  /** 真实切片数（调用方用它覆盖 estimateChunks 的估算值）。 */
  chunks: number;
  /** 向量是否真的写进了索引；false = 正文/BM25 可用但语义召回缺数据。 */
  vectorIndexed: boolean;
  /** 未写入向量的原因（透明转发 indexChunks 的结果）。 */
  skipped?: "space-mismatch" | "empty";
}

/**
 * 解析切片并写入向量/BM25 索引，返回**真实切片数**与向量写入结果。
 * 早前返回 void，调用方只能先用 estimateChunks() 估算并写进 doc.chunks，
 * 导致 UI 显示「1 个切片」而实际有 5 个以上（估算与真实值偏离）。
 * 同时回传 indexChunks 的 `indexed/skipped`，让调用方能把
 * 「向量缺失」写进文档记录并在 UI 暴露（跨 embedding 空间时 BM25 仍有数据）。
 */
export async function indexDocument(
  doc: KbDocument,
  settings: KbSettings
): Promise<IndexDocumentResult> {
  if (!doc.content || !doc.content.trim()) {
    return { chunks: 0, vectorIndexed: false, skipped: "empty" };
  }
  await clearDoc(doc.kbId, doc.id);
  clearBM25Doc(doc.kbId, doc.id);
  clearParentMap(doc.kbId, doc.id);

  const chunks = chunkDocument(doc, settings);

  const [vector] = await Promise.all([
    indexChunks(doc.kbId, doc.id, doc.name, chunks),
    Promise.resolve(indexBM25(doc.kbId, doc.id, doc.name, chunks)),
  ]);
  return {
    chunks: chunks.length,
    vectorIndexed: vector.indexed,
    ...(vector.skipped ? { skipped: vector.skipped } : {}),
  };
}

/**
 * 从文档正文确定性切片（indexDocument 与水合后的索引重建共用单一实现，
 * 保证重建出的切片与上传时逐字一致——chunkSize/chunkOverlap 来自 KB settings）。
 * PARENT_CHILD_CHUNKING 开启时同时填充 parent map。
 */
function chunkDocument(doc: KbDocument, settings: KbSettings): string[] {
  const useParentChild = process.env.PARENT_CHILD_CHUNKING === "true";
  if (useParentChild) {
    const results = smartChunk(doc.content!, {
      chunkSize: settings.chunkSize,
      chunkOverlap: settings.chunkOverlap,
      addSectionPrefix: true,
      parentChild: true,
    });
    const store = getParentStore();
    for (let i = 0; i < results.length; i++) {
      if (results[i].parentText) {
        store.map.set(`${doc.kbId}:${doc.id}:${i}`, results[i].parentText!);
      }
    }
    return results.map((r) => r.text);
  }
  return chunkText(doc.content!, settings.chunkSize, settings.chunkOverlap);
}

export interface RebuildIndexResult {
  chunks: number;
  /** 向量是否本次重建写入；false 时检索退化为纯关键词（hybridSearch 空向量分支兜底）。 */
  vectorIndexed: boolean;
}

/**
 * （2026-12-11 不变量审计）：冷启动后按文档正文重建检索索引。
 *
 * __KAI_BM25__ / __KAI_VS__ 是进程级内存状态，重启即空，而 hydrate 只恢复
 * 文档行——不重建的话所有 KB 检索静默归零（retrieve 返回空且无错误提示）。
 *
 * 成本边界：
 *   - BM25 恒重建（tokenizer 纯本地，零外部成本）；
 *   - 向量仅在 memory 后端 + 本地 embedding（免费且确定性）时重建；配置了
 *     API embedding 时不烧重启预算，检索暂走纯关键词，直至显式重建索引
 *     （与跨空间降级同口径）；pgvector 模式向量在 DB 中持久存在，绝不重写。
 */
export async function rebuildDocIndex(
  doc: KbDocument,
  settings: KbSettings
): Promise<RebuildIndexResult> {
  if (!doc.content || !doc.content.trim()) {
    return { chunks: 0, vectorIndexed: false };
  }
  // 注意：不调用 clearDoc——pgvector 模式下向量持久在 DB，清除即毁数据；
  // memory 模式下重启后向量本就为空。BM25 与 parent map 是纯内存态，可安全清除。
  clearBM25Doc(doc.kbId, doc.id);
  clearParentMap(doc.kbId, doc.id);

  const chunks = chunkDocument(doc, settings);
  indexBM25(doc.kbId, doc.id, doc.name, chunks);

  const backend = process.env.VECTOR_STORE || "memory";
  const { embeddingModel } = await import("@/lib/llm/provider");
  const localEmbed = backend === "memory" && (await embeddingModel()) === "local";
  const vectorIndexed = localEmbed ? (await indexChunks(doc.kbId, doc.id, doc.name, chunks)).indexed : false;
  return { chunks: chunks.length, vectorIndexed };
}

/**
 * 跨进程回源后的本进程索引替换（如 web 发现 worker 已把文档处理为 ready）：
 * 按传入的已落库正文快照重建本地 BM25 / parent map / memory 向量，不修改 doc
 * 业务字段、不递增 version、不写库也不发事件，调用方不会因此陷入回源循环。
 *
 * 与冷启动 rebuildDocIndex 的差异：memory 后端始终写入本进程向量（worker 的内存
 * 向量对本进程不可见，远端 embedding 同样需要在本进程补齐）；pgvector 后端的向量
 * 已在共享 PG 中，只重建本地 BM25，且绝不调用 clearDoc 以免误删 DB 向量。
 */
export async function rebuildLocalDocIndex(
  doc: KbDocument,
  settings: KbSettings
): Promise<RebuildIndexResult> {
  clearBM25Doc(doc.kbId, doc.id);
  clearParentMap(doc.kbId, doc.id);
  if (!doc.content || !doc.content.trim()) {
    return { chunks: 0, vectorIndexed: false };
  }

  const chunks = chunkDocument(doc, settings);
  indexBM25(doc.kbId, doc.id, doc.name, chunks);

  if ((process.env.VECTOR_STORE || "memory") === "pgvector") {
    return { chunks: chunks.length, vectorIndexed: false };
  }
  // MemoryVectorStore.indexChunks 会先移除该 docId 的旧向量再写入，重索引安全。
  const vector = await indexChunks(doc.kbId, doc.id, doc.name, chunks);
  return { chunks: chunks.length, vectorIndexed: vector.indexed };
}
