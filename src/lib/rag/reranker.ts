// ---------------------------------------------------------------------------
// Reranker - LLM-based reranking of retrieval candidates.
//
// After hybrid retrieval produces a candidate pool, the reranker asks the
// configured LLM to reorder the candidates by relevance to the query. This
// improves Top-K precision beyond what rank-fusion alone achieves, because
// the LLM can assess semantic relevance that vector distance and keyword
// overlap miss.
//
// Graceful fallback: when no LLM is configured (demo mode) or RERANK_ENABLED
// is "false", rerank() returns the candidates in their original order.
// ---------------------------------------------------------------------------

import { chatComplete, isLLMEnabled, llmLabel } from "@/lib/llm/provider";
import { log } from "@/lib/observability/log";
import type { RetrievedChunk } from "./types";

function rerankEnabled(): boolean {
  return process.env.RERANK_ENABLED !== "false";
}

function rerankCandidates(): number {
  const v = parseInt(process.env.RERANK_CANDIDATES || "20", 10);
  return Number.isFinite(v) && v > 0 ? v : 20;
}

/**
 * 已排序结果缓存：同一 query + 同一候选集（重复提问/重新生成）直接复用
 * 上次的 LLM 排序，跳过一次串行 LLM 往返。
 */
const rerankCache = new Map<string, number[]>();
const RERANK_CACHE_MAX = 100;

function rerankCacheKey(query: string, candidates: RetrievedChunk[]): string {
  return `${query}\n${candidates.map((c) => `${c.docId}:${c.chunkIndex}`).join(",")}`;
}

function rerankCachePut(key: string, order: number[]): void {
  if (rerankCache.size >= RERANK_CACHE_MAX) {
    rerankCache.delete(rerankCache.keys().next().value as string);
  }
  rerankCache.set(key, order);
}

/**
 * Rerank retrieval candidates by LLM-assessed relevance to the query.
 * Returns the top-K most relevant chunks. Falls back to original order
 * when LLM is unavailable or reranking is disabled.
 */
export async function rerank(
  query: string,
  chunks: RetrievedChunk[],
  topK: number
): Promise<RetrievedChunk[]> {
  // 候选数 ≤ topK 时排序无增益（全部入选，仅顺序变化），直接返回——
  // 2026-12-12 用户模拟实测：2 候选 topK=5 时一次 LLM 往返白烧 ~5s。
  if (chunks.length <= topK) return chunks.slice(0, topK);
  if (!rerankEnabled()) return chunks.slice(0, topK);

  const llmOn = await isLLMEnabled();
  if (!llmOn) return chunks.slice(0, topK);

  try {
    const candidates = chunks.slice(0, rerankCandidates());
    // 缓存键含模型身份（llmLabel）——不同用户/模型不共享排序结果。
    const cacheKey = `${await llmLabel()}\n${rerankCacheKey(query, candidates)}`;
    const cachedOrder = rerankCache.get(cacheKey);
    if (cachedOrder) {
      return cachedOrder
        .map((idx) => candidates[idx])
        .filter((c): c is RetrievedChunk => c !== undefined)
        .slice(0, topK);
    }

    const labeled = candidates
      .map((c, i) => `[${i}] ${c.text.slice(0, 500)}`)
      .join("\n\n");

    const systemPrompt =
      "You are a relevance ranking expert. Given a user query and candidate text passages (each labeled [0], [1], etc.), " +
      "return ONLY a comma-separated list of indices ordered by relevance to the query, most relevant first. " +
      "Do not include any other text. Example output: 3,0,1,2";

    const userPrompt = `Query: ${query}\n\nCandidates:\n${labeled}`;

    const response = await chatComplete(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      { temperature: 0, maxTokens: 200 }
    );

    const order = parseIndexList(response, candidates.length);
    if (order.length === 0) return chunks.slice(0, topK);

    rerankCachePut(cacheKey, order);

    const reranked = order
      .map((idx) => candidates[idx])
      .filter((c): c is RetrievedChunk => c !== undefined);
    return reranked.slice(0, topK);
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err }, "[rerank] failed, returning original order");
    return chunks.slice(0, topK);
  }
}

/** Parse a comma-separated index list from the LLM response.
 *  Returns valid indices within [0, maxIndex]. Empty on parse failure. */
export function parseIndexList(response: string, maxIndex: number): number[] {
  if (!response) return [];
  const tokens = response
    .replace(/[\[\]]/g, "")
    .split(/[,\s\n]+/)
    .map((t) => t.trim())
    .filter((t) => /^\d+$/.test(t));
  const seen = new Set<number>();
  const result: number[] = [];
  for (const t of tokens) {
    const idx = parseInt(t, 10);
    if (idx >= 0 && idx <= maxIndex && !seen.has(idx)) {
      seen.add(idx);
      result.push(idx);
    }
  }
  return result;
}

export const __test = {
  rerankEnabled,
  rerankCandidates,
  clearCache: () => rerankCache.clear(),
};
