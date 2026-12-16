// ---------------------------------------------------------------------------
// MemoryVectorStore - in-memory vector index (default / demo mode).
//
// Per-KB vector index persisted on globalThis for dev HMR survival.
// Uses brute-force cosine similarity - fine for small datasets (< 50k chunks).
// ---------------------------------------------------------------------------

import { cosine, EmbeddingDimensionMismatchError } from "@/lib/llm/embeddings";
import { log } from "@/lib/obs/log";
import type { VectorStore, SearchResult } from "./vector-index-interface";

interface StoredChunk {
  docId: string;
  docName: string;
  chunkIndex: number;
  text: string;
  vector: Float32Array;
}

const g = globalThis as unknown as { __KAI_VS__?: Map<string, StoredChunk[]> };
function store(): Map<string, StoredChunk[]> {
  if (!g.__KAI_VS__) g.__KAI_VS__ = new Map();
  return g.__KAI_VS__;
}

export class MemoryVectorStore implements VectorStore {
  async indexChunks(
    kbId: string,
    docId: string,
    docName: string,
    chunks: string[],
    vectors: Float32Array[]
  ): Promise<void> {
    const s = store();
    const list = s.get(kbId) ?? [];
    // Remove existing chunks for this doc (re-index safe)
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].docId === docId) list.splice(i, 1);
    }
    chunks.forEach((text, idx) => {
      list.push({ docId, docName, chunkIndex: idx, text, vector: vectors[idx] });
    });
    s.set(kbId, list);
  }

  async clearDoc(kbId: string, docId: string): Promise<void> {
    const s = store();
    const list = s.get(kbId);
    if (!list) return;
    s.set(
      kbId,
      list.filter((c) => c.docId !== docId)
    );
  }

  async clearKb(kbId: string): Promise<void> {
    store().delete(kbId);
  }

  async search(
    kbId: string,
    queryVec: Float32Array,
    topK: number
  ): Promise<SearchResult[]> {
    const list = store().get(kbId) ?? [];
    if (list.length === 0) return [];

    // 维度校验：查询向量必须与索引向量同一空间。维度不同时宁可让检索失败
    // （上层会记录 RAG 失败并返回错误），也不返回 NaN 分数导致"看起来有结果、
    // 实际是随机顺序"的静默降级。
    const indexDims = [...new Set(list.map((c) => c.vector.length))];
    if (indexDims.length > 1 || queryVec.length !== indexDims[0]) {
      const msg =
        `[rag] kb=${kbId} 向量维度不一致：query=${queryVec.length}，` +
        `index=${indexDims.join("/")}；请重建该知识库的索引（本次不返回向量召回结果）`;
      log.error(msg);
      throw new EmbeddingDimensionMismatchError(queryVec.length, indexDims[0], `kb=${kbId}`);
    }

    return list
      .map((c) => ({
        docId: c.docId,
        docName: c.docName,
        chunkIndex: c.chunkIndex,
        text: c.text,
        score: cosine(queryVec, c.vector),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  async chunkCount(kbId: string): Promise<number> {
    return store().get(kbId)?.length ?? 0;
  }
}
