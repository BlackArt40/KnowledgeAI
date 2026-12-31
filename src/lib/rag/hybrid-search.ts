// ---------------------------------------------------------------------------
// Hybrid Search - combines vector (semantic) and BM25 (keyword) retrieval
// using Reciprocal Rank Fusion (RRF).
//
// RRF merges two ranked lists into one by scoring each item as:
//   score = 1 / (k + rank_in_list)
// where k is a smoothing constant (default 60).
//
// This approach requires no score calibration between the two systems and
// consistently outperforms either method alone.
//
// References: Cormack et al., "Reciprocal Rank Fusion outperforms Condorcet
//             and individual rank learning methods" (SIGIR 2009)
// ---------------------------------------------------------------------------

import { search } from "./vector-index";
import { searchBM25 } from "./bm25";
import type { RetrievedChunk } from "./types";

const RRF_K = 60; // standard RRF constant

export interface HybridSearchOptions {
  topK?: number;
  /** Weight for vector search (0-1, default 0.5 = equal) */
  vectorWeight?: number;
  /** Weight for BM25 search (0-1, default 0.5 = equal) */
  keywordWeight?: number;
  /** Filter by document IDs (only return chunks from these docs) */
  docIdFilter?: string[];
  /** Only return chunks from documents uploaded after this timestamp (ms epoch) */
  createdAfter?: number;
  /**
   * 当前请求者可见的文档 ID 集合（opt-in）。
   * 传入后：向量与 BM25 召回在取候选/截断前就过滤不可见 docId，融合后再做一层
   * 兜底过滤，保证不可见候选绝不进入 RRF / rerank；空集合直接返回空结果。
   */
  visibleDocIds?: ReadonlySet<string>;
  /**
   * 跳过向量召回，只用 BM25。用于“query 向量与知识库索引不在同一向量空间”
   * 的情况（见 vector-index.ts 的 embedding space 记录）：宁可少召回，也不
   * 拿不同空间的向量算相似度。
   */
  skipVector?: boolean;
}

/** RRF 融合只依赖这些字段，向量与 BM25 两种结果都满足。 */
type RankedChunk = {
  docId: string;
  docName: string;
  chunkIndex: number;
  text: string;
  score: number;
};

/** createdAfter → 文档 id 集合；与调用方给的 docIdFilter 取交集。 */
async function resolveDocFilter(
  kbId: string,
  options?: HybridSearchOptions
): Promise<Set<string> | null> {
  const docFilter = options?.docIdFilter ? new Set(options.docIdFilter) : null;
  if (!options?.createdAfter) return docFilter;
  try {
    const { listDocuments } = await import("@/lib/kb/store");
    const recent = new Set(
      listDocuments(kbId).filter((d) => d.uploadedAt > options.createdAfter!).map((d) => d.id)
    );
    return docFilter ? new Set([...docFilter].filter((id) => recent.has(id))) : recent;
  } catch {
    // KB store unavailable - createdAfter filter cannot be applied
    return docFilter;
  }
}

function applyDocFilter<T extends { docId: string }>(
  rows: T[],
  filter: Set<string> | null,
  visibleDocIds?: ReadonlySet<string>
): T[] {
  let out = filter ? rows.filter((r) => filter.has(r.docId)) : rows;
  if (visibleDocIds) out = out.filter((r) => visibleDocIds.has(r.docId));
  return out;
}

/** RRF 融合：按排名累加 1/(k+rank)，同一 chunk 的两路分数相加。 */
function fuseRrf(
  vectorResults: RankedChunk[],
  bm25Results: RankedChunk[],
  topK: number,
  vWeight: number,
  kWeight: number
): RetrievedChunk[] {
  const fused = new Map<string, { chunk: RetrievedChunk; score: number }>();

  vectorResults.forEach((r, rank) => {
    const key = `${r.docId}:${r.chunkIndex}`;
    const score = vWeight * (1 / (RRF_K + rank + 1));
    fused.set(key, { chunk: { ...r, score }, score });
  });

  bm25Results.forEach((r, rank) => {
    const key = `${r.docId}:${r.chunkIndex}`;
    const score = kWeight * (1 / (RRF_K + rank + 1));
    const existing = fused.get(key);
    if (existing) {
      existing.score += score;
      existing.chunk.score = existing.score;
    } else {
      fused.set(key, {
        chunk: {
          docId: r.docId,
          docName: r.docName,
          chunkIndex: r.chunkIndex,
          text: r.text,
          score,
        },
        score,
      });
    }
  });

  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((v) => v.chunk);
}

/**
 * Hybrid retrieval combining vector + BM25 via RRF.
 * Falls back to vector-only when BM25 index is empty.
 */
export async function hybridSearch(
  kbId: string,
  query: string,
  queryVec: Float32Array,
  options?: HybridSearchOptions
): Promise<RetrievedChunk[]> {
  const topK = options?.topK ?? 5;
  const visibleDocIds = options?.visibleDocIds;
  if (visibleDocIds && visibleDocIds.size === 0) return [];
  const docFilter = await resolveDocFilter(kbId, options);

  // Fetch more candidates than topK for better fusion
  const candidateK = Math.max(topK * 3, 15);

  // Run both searches in parallel（skipVector: 向量与索引不同空间，只走 BM25）
  const [vectorResults, bm25Results] = await Promise.all([
    options?.skipVector
      ? Promise.resolve([])
      : search(kbId, queryVec, candidateK, visibleDocIds),
    Promise.resolve(searchBM25(kbId, query, candidateK, visibleDocIds)),
  ]);

  const vFiltered = applyDocFilter(vectorResults, docFilter, visibleDocIds);
  const bFiltered = applyDocFilter(bm25Results, docFilter, visibleDocIds);

  // If BM25 is empty, return vector results directly
  if (bFiltered.length === 0) return vFiltered.slice(0, topK);

  // If vector is empty, return BM25 results directly
  if (vFiltered.length === 0) {
    return bFiltered.slice(0, topK).map((r) => ({
      docId: r.docId,
      docName: r.docName,
      chunkIndex: r.chunkIndex,
      text: r.text,
      score: r.score,
    }));
  }

  return fuseRrf(
    vFiltered,
    bFiltered,
    topK,
    options?.vectorWeight ?? 0.5,
    options?.keywordWeight ?? 0.5
  );
}
