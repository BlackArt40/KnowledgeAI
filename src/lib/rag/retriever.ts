// ---------------------------------------------------------------------------
// Retriever - orchestration entry point for RAG retrieval.
//
// Pipeline: query rewrite (multi-query fusion) -> hybrid search (vector +
// BM25 RRF per query) -> cross-query RRF fusion -> LLM reranking -> top-K.
//
// Every stage gracefully degrades: when no LLM is configured (demo mode),
// query rewrite returns [originalQuery] and reranking is a no-op, so the
// pipeline collapses to the original hybridSearch behavior.
// ---------------------------------------------------------------------------

import { embedText } from "@/lib/llm/provider";
import { hybridSearch } from "./hybrid-search";
import { resolveKbEmbeddingSpace, type KbEmbeddingSpace } from "./vector-index";
import { rewriteQuery } from "./query-rewrite";
import { rerank } from "./reranker";
import { getParentText } from "./indexer";
import { recordRag } from "@/lib/observability/metrics";
import { withSpan } from "@/lib/observability/trace";
import { log } from "@/lib/observability/log";
import type { RetrievedChunk } from "./types";

const MULTI_QUERY_RRF_K = 60;

/** 已经告警过的 KB（避免每次检索都刷一条 warn）。 */
const warnedSpaceMismatch = new Set<string>();

/**
 * query 向量是否与知识库的索引向量同空间。
 *
 * 不同空间时只走 BM25：拿不同维度的向量算余弦相似度没有意义（pgvector 还会
 * 直接抛维度错误），而且这通常意味着 embedding 服务抖动过一次，属于需要
 * 重建索引的状态，不是可以静默兜底的场景。
 */
function spaceMismatch(kbId: string, space: KbEmbeddingSpace | undefined, queryDim: number): boolean {
  if (!space || space.dim === queryDim) return false;
  if (!warnedSpaceMismatch.has(kbId)) {
    warnedSpaceMismatch.add(kbId);
    log.warn(
      `[rag] kb=${kbId} 向量空间不一致（索引 dim=${space.dim} model=${space.model}，query dim=${queryDim}）：` +
        `本次检索跳过向量召回，只用关键词（BM25）。请重建该知识库的索引。`
    );
  }
  return true;
}

function candidatePoolSize(): number {
  const v = parseInt(process.env.RERANK_CANDIDATES || "20", 10);
  return Number.isFinite(v) && v > 0 ? v : 20;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 改写等待预算（QUERY_REWRITE_BUDGET_MS，默认 2000，0 = 完全不等改写）。
 * 2026-12-12 用户模拟实测：中转站 LLM 单次往返 ~5s，串行等改写让问答首响应
 * 膨胀到 ~14s，而检索本体仅 3ms。改为竞速：改写在预算内返回则参与多路融合，
 * 超时则立即用原查询单路检索生成（放弃的改写结果仍会进 LRU 缓存，惠及后续
 * 相同提问）。
 */
function rewriteBudgetMs(): number {
  const v = parseInt(process.env.QUERY_REWRITE_BUDGET_MS || "2000", 10);
  return Number.isFinite(v) && v >= 0 ? v : 2000;
}

/** Retrieve candidates from multiple queries, fused via RRF across queries. */
async function multiQueryRetrieve(
  kbId: string,
  queries: string[],
  candidateK: number,
  visibleDocIds?: ReadonlySet<string>
): Promise<RetrievedChunk[]> {
  if (visibleDocIds && visibleDocIds.size === 0) return [];
  // 所有子查询共用同一 embedding 空间记录，先解析一次再并行召回。
  const space = await resolveKbEmbeddingSpace(kbId);
  const perQueryResults = await Promise.all(
    queries.map(async (q) => {
      const qv = await embedText(q);
      // 只在跨空间 / 指定可见集合时显式传参，保证普通路径的调用形状不变。
      const mismatch = spaceMismatch(kbId, space, qv.length);
      return hybridSearch(kbId, q, qv, {
        topK: candidateK,
        ...(mismatch ? { skipVector: true } : {}),
        ...(visibleDocIds ? { visibleDocIds } : {}),
      });
    })
  );

  if (perQueryResults.length === 1) return perQueryResults[0];

  const fused = new Map<string, { chunk: RetrievedChunk; score: number }>();
  for (const results of perQueryResults) {
    results.forEach((r, rank) => {
      const key = `${r.docId}:${r.chunkIndex}`;
      const rrfScore = 1 / (MULTI_QUERY_RRF_K + rank + 1);
      const existing = fused.get(key);
      if (existing) {
        existing.score += rrfScore;
        existing.chunk.score = existing.score;
      } else {
        fused.set(key, { chunk: { ...r, score: rrfScore }, score: rrfScore });
      }
    });
  }

  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score)
    .map((v) => v.chunk)
    .filter((c) => !visibleDocIds || visibleDocIds.has(c.docId))
    .slice(0, candidateK);
}

/**
 * Retrieve top-K chunks for a query using the full enhanced pipeline:
 * query rewrite -> multi-query hybrid search -> cross-query RRF fusion ->
 * LLM reranking. Interface unchanged from original; all enhancements are
 * env-gated with graceful demo fallback.
 */
/** Expand child chunks into their parent context (parent-child strategy).
 *  When PARENT_CHILD_CHUNKING is enabled, indexed chunks are small "children"
 *  but the retriever returns the larger "parent" text for richer generation
 *  context. Multiple children from the same parent are deduplicated. */
function expandWithParent(
  chunks: RetrievedChunk[],
  kbId: string
): RetrievedChunk[] {
  const seen = new Set<string>();
  const expanded: RetrievedChunk[] = [];
  for (const chunk of chunks) {
    const parentText = getParentText(kbId, chunk.docId, chunk.chunkIndex);
    if (parentText) {
      const dedupKey = `${chunk.docId}:${chunk.chunkIndex}`;
      if (!seen.has(dedupKey)) {
        seen.add(dedupKey);
        expanded.push({ ...chunk, text: parentText });
      }
    } else {
      expanded.push(chunk);
    }
  }
  return expanded;
}

export async function retrieve(
  kbId: string,
  query: string,
  topK: number,
  visibleDocIds?: ReadonlySet<string>
): Promise<RetrievedChunk[]> {
  const start = Date.now();
  let failed = false;
  try {
    // 权限集合为空：短路返回空，不做改写/向量化/召回/rerank，绝不退化为全量检索。
    if (visibleDocIds && visibleDocIds.size === 0) return [];
    return await withSpan("rag.retrieve", "rag", { kbId, queryLen: query.length, topK }, async () => {
      const candidateK = Math.max(candidatePoolSize(), topK);
      // 改写与预算竞速：预算内返回 → 多路融合；超时/禁用 → 原查询单路。
      const rewriteP = rewriteQuery(query);
      const budgetMs = rewriteBudgetMs();
      let queries: string[];
      if (budgetMs === 0) {
        queries = [query];
        void rewriteP.catch(() => {}); // 后台继续跑，结果进缓存供后续提问复用
      } else {
        const winner = await Promise.race([
          rewriteP.then((q) => ({ queries: q })),
          sleep(budgetMs).then(() => null),
        ]);
        queries = winner ? winner.queries : [query];
      }
      const candidates = await multiQueryRetrieve(kbId, queries, candidateK, visibleDocIds);
      // 兜底过滤后再重排：传给第三方 LLM reranker 的候选绝不包含不可见文档正文。
      const safeCandidates = visibleDocIds
        ? candidates.filter((c) => visibleDocIds.has(c.docId))
        : candidates;
      const reranked = await rerank(query, safeCandidates, topK, {
        scope: { kbId, ...(visibleDocIds ? { visibleDocIds } : {}) },
      });
      return expandWithParent(reranked, kbId);
    });
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    recordRag(Date.now() - start, failed);
  }
}
