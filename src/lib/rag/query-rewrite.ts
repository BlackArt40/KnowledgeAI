// ---------------------------------------------------------------------------
// Query Rewrite - LLM-based multi-query fusion.
//
// Expands a user query into N alternative phrasings (synonyms, paraphrases).
// Each rewrite is retrieved independently and the results are fused via RRF,
// improving recall by catching relevant chunks that the original phrasing
// missed (e.g., different terminology, language variations).
//
// Graceful fallback: when no LLM is configured (demo mode) or
// QUERY_REWRITE_ENABLED is "false", returns [originalQuery] (no expansion).
// ---------------------------------------------------------------------------

import { chatComplete, isLLMEnabled, llmLabel } from "@/lib/llm/provider";
import { log } from "@/lib/observability/log";

function rewriteEnabled(): boolean {
  return process.env.QUERY_REWRITE_ENABLED !== "false";
}

function rewriteCount(): number {
  const v = parseInt(process.env.QUERY_REWRITE_COUNT || "3", 10);
  return Number.isFinite(v) && v > 0 ? v : 3;
}

/** 已改写过的查询 → 改写结果（含原查询）。重复提问/重新生成时跳过一次 LLM 往返。 */
const rewriteCache = new Map<string, string[]>();
const REWRITE_CACHE_MAX = 100;

function cachePut(key: string, value: string[]): void {
  if (rewriteCache.size >= REWRITE_CACHE_MAX) {
    rewriteCache.delete(rewriteCache.keys().next().value as string);
  }
  rewriteCache.set(key, value);
}

/**
 * Expand a query into N alternative phrasings via the LLM.
 * The returned array always includes the original query (first element).
 * Falls back to [query] when LLM is unavailable or rewrite is disabled.
 *
 * （2026-12-11 不变量审计）：缓存键必须含模型身份（llmLabel）——runWithUser
 * 按 per-user 解析模型，缺这个维度时用户 A 的模型产出的改写会命中给模型 B 的用户。
 */
export async function rewriteQuery(query: string): Promise<string[]> {
  const key = `${await llmLabel()}\n${query}`;
  const cached = rewriteCache.get(key);
  if (cached) return cached;

  const result = await rewriteQueryUncached(query);
  cachePut(key, result);
  return result;
}

async function rewriteQueryUncached(query: string): Promise<string[]> {
  if (!rewriteEnabled()) return [query];

  const llmOn = await isLLMEnabled();
  if (!llmOn) return [query];

  try {
    const n = rewriteCount();
    const systemPrompt =
      "You are a search query expansion expert. Given a user query, generate alternative phrasings " +
      "that capture the same information need using different terminology, synonyms, or language. " +
      `Return exactly ${n} alternative queries, one per line. Do not number them or add any other text.`;

    const response = await chatComplete(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: query },
      ],
      { temperature: 0.5, maxTokens: 200 }
    );

    const rewrites = parseQueryLines(response, n);
    if (rewrites.length === 0) return [query];
    return [query, ...rewrites];
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err }, "[query-rewrite] failed, returning original query");
    return [query];
  }
}

/** Parse LLM response into individual query lines.
 *  Filters empty/duplicate lines, caps at maxCount. */
export function parseQueryLines(response: string, maxCount: number): string[] {
  if (!response) return [];
  const lines = response
    .split("\n")
    .map((l) => l.replace(/^\d+[\.\)]\s*/, "").trim())
    .filter((l) => l.length > 0);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(line);
    }
    if (result.length >= maxCount) break;
  }
  return result;
}

export const __test = {
  rewriteEnabled,
  rewriteCount,
  clearCache: () => rewriteCache.clear(),
};
