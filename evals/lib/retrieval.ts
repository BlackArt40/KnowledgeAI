import { indexBM25, clearBM25Kb, searchBM25 } from "@/lib/rag/bm25";
import { hybridSearch } from "@/lib/rag/hybrid-search";
import { MemoryVectorStore } from "@/lib/rag/vector-index-memory";
import { search as vectorSearch } from "@/lib/rag/vector-index";
import type { RetrievedChunk } from "@/lib/rag/types";
import { applyRerankIndices } from "@/lib/rag/reranker";
import { graphRankChunks } from "@/lib/knowledge-graph/graph-rag";
import { indexDocGraph, resetGraphStore } from "@/lib/knowledge-graph/store";
import { visibleDocIdsFor, buildChunkIndex } from "./acl";
import type {
  Corpus,
  EmbeddingsFixture,
  GoldenItem,
  GroupId,
  RerankFixture,
  RewritesFixture,
} from "./schema";

export const EVAL_KB_ID = "kb_eval_offline";
export const TOP_K = 10;
export const CANDIDATE_POOL_SIZE = 20;
export const CONTEXT_K = 5;
const MULTI_QUERY_RRF_K = 60; // mirrors src/lib/rag/retriever.ts

export const GROUP_DESCRIPTIONS: Record<GroupId, string> = {
  bm25: "BM25 keyword only (repo searchBM25 with ACL visibleDocIds pushdown), topK=10",
  vector: "Dense vector cosine only (fixture E5 vectors via repo MemoryVectorStore search), topK=10",
  hybrid: "Hybrid BM25 + dense vector Reciprocal Rank Fusion (repo hybridSearch, k=60, weights 0.5/0.5), topK=10",
  hybrid_rewrite:
    "Hybrid RRF + LLM query rewrite: [original + LLM rewrites] each run hybridSearch with topK=candidateK=20, fused by cross-query RRF k=60 (repo multiQueryRetrieve formula, pool=20), sliced to topK=10",
  hybrid_rerank:
    "Hybrid + rewrite + LLM rerank: candidate pool=20 from hybrid_rewrite, reordered by recorded LLM reranker order with omitted candidates appended in original order (repo applyRerankIndices semantics), topK=10",
  graph_off:
    "GraphRAG OFF control arm: identical base full pipeline (hybrid + rewrite + LLM rerank over pool=20 -> topK=10), matching answer-pipeline.ts with kb.settings.graphRag !== true",
  graph_on:
    "GraphRAG ON: identical base full pipeline topK=10 chunks re-ranked by repo graphRankChunks (offline regex extractEntities/extractRelations indexDocGraph graph, 1-hop neighbor boost NEIGHBOR_BOOST=0.8), matching answer-pipeline.ts",
};

export function cosineSim(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export interface RetrievalContext {
  corpus: Corpus;
  embeddings: EmbeddingsFixture;
  rewrites: RewritesFixture;
  rerank: RerankFixture;
  byId: ReturnType<typeof buildChunkIndex>["byId"];
  byDocKey: Map<string, string>;
  vectorStore: MemoryVectorStore;
}

export async function setupRetrieval(
  corpus: Corpus,
  embeddings: EmbeddingsFixture,
  rewrites: RewritesFixture,
  rerank: RerankFixture
): Promise<RetrievalContext> {
  process.env.VECTOR_STORE = "memory";
  clearBM25Kb(EVAL_KB_ID);
  const vectorStore = new MemoryVectorStore();
  await vectorStore.clearKb(EVAL_KB_ID);
  resetGraphStore();

  for (const doc of corpus.docs) {
    const texts = doc.chunks.map((c) => c.text);
    indexBM25(EVAL_KB_ID, doc.id, doc.name, texts);
    const vecs = doc.chunks.map((c) => {
      const v = embeddings.chunkVectors[c.id];
      if (!v || v.length !== embeddings.dimensions) {
        throw new Error(`Missing fixture vector for chunk ${c.id}`);
      }
      return new Float32Array(v);
    });
    await vectorStore.indexChunks(EVAL_KB_ID, doc.id, doc.name, texts, vecs);

    // Offline deterministic regex NER graph (extractEntities/extractRelations);
    // persistEntity is a no-op when DATABASE_URL is unset. GraphRAG on/off only
    // reorders chunks that already passed the ACL filter.
    await indexDocGraph(EVAL_KB_ID, doc.id, texts.join("\n"));
  }

  const { byId, byDocKey } = buildChunkIndex(corpus);
  return { corpus, embeddings, rewrites, rerank, byId, byDocKey, vectorStore };
}

function toChunkIds(ctx: RetrievalContext, chunks: readonly RetrievedChunk[]): string[] {
  const ids: string[] = [];
  for (const c of chunks) {
    const id = ctx.byDocKey.get(`${c.docId}::${c.chunkIndex}`);
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Exact cross-query RRF fusion logic from src/lib/rag/retriever.ts multiQueryRetrieve,
 * using fixture query vectors. `candidateK` is the per-query topK and final pool slice.
 */
export async function getMultiQueryPool(
  ctx: RetrievalContext,
  item: GoldenItem,
  candidateK: number,
  visibleDocIds: ReadonlySet<string>
): Promise<RetrievedChunk[]> {
  const rw = ctx.rewrites.items[item.id];
  const rewrites = rw?.rewrites ?? [];
  const queries = [item.query, ...rewrites];
  const origVec = ctx.embeddings.queryVectors[item.id];
  const rewriteVecs = ctx.embeddings.rewriteVectors[item.id] ?? [];
  const vecs: Array<number[] | undefined> = [origVec, ...rewriteVecs.slice(0, rewrites.length)];

  const perQuery = await Promise.all(
    queries.map((q, i) => {
      const vec = vecs[i];
      if (!vec) throw new Error(`Missing query/rewrite vector for ${item.id} #${i}`);
      return hybridSearch(EVAL_KB_ID, q, new Float32Array(vec), {
        topK: candidateK,
        visibleDocIds,
      });
    })
  );

  if (perQuery.length === 1) {
    return (perQuery[0] ?? []).filter((c) => visibleDocIds.has(c.docId)).slice(0, candidateK);
  }

  const fused = new Map<string, { chunk: RetrievedChunk; score: number }>();
  for (const results of perQuery) {
    results.forEach((r, rank) => {
      const key = `${r.docId}:${r.chunkIndex}`;
      const score = 1 / (MULTI_QUERY_RRF_K + rank + 1);
      const existing = fused.get(key);
      if (existing) {
        existing.score += score;
        existing.chunk.score = existing.score;
      } else {
        fused.set(key, { chunk: { ...r, score }, score });
      }
    });
  }

  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score)
    .map((v) => v.chunk)
    .filter((c) => visibleDocIds.has(c.docId))
    .slice(0, candidateK);
}

/**
 * Applies recorded LLM reranker output with exact reranker.ts mapping/slicing semantics
 * (shared applyRerankIndices: LLM valid indices first + omitted pool tail appended in
 * original order; pool.length <= topK or empty order returns original-order slice).
 */
export function applyRerankFixture(pool: readonly RetrievedChunk[], orderedIndices: readonly number[], topK: number): RetrievedChunk[] {
  if (pool.length <= topK) return pool.slice(0, topK);
  return applyRerankIndices(pool, orderedIndices, topK);
}

/** Candidate pool passed to the LLM reranker (mirrors retrieve() safeCandidates). */
export async function getRerankPool(
  ctx: RetrievalContext,
  item: GoldenItem
): Promise<RetrievedChunk[]> {
  return getMultiQueryPool(ctx, item, CANDIDATE_POOL_SIZE, visibleDocIdsFor(ctx.corpus, item.principalUserId, item.workspaceId));
}

/** Returns top-10 ranked chunks (and full pool candidateIds for pool diagnostics). */
export async function retrieveGroup(
  ctx: RetrievalContext,
  group: GroupId,
  item: GoldenItem
): Promise<{ rankedChunkIds: string[]; rankedScores: number[] }> {
  const visibleDocIds = visibleDocIdsFor(ctx.corpus, item.principalUserId, item.workspaceId);
  const qVec = ctx.embeddings.queryVectors[item.id];
  if (!qVec) throw new Error(`Missing query vector for ${item.id}`);

  let chunks: RetrievedChunk[] = [];
  switch (group) {
    case "bm25": {
      const hits = searchBM25(EVAL_KB_ID, item.query, TOP_K, visibleDocIds);
      return {
        rankedChunkIds: toChunkIds(ctx, hits),
        rankedScores: hits.map((h) => h.score),
      };
    }
    case "vector": {
      const hits = await vectorSearch(EVAL_KB_ID, new Float32Array(qVec), TOP_K, visibleDocIds);
      return {
        rankedChunkIds: toChunkIds(ctx, hits),
        rankedScores: hits.map((h) => h.score),
      };
    }
    case "hybrid": {
      chunks = await hybridSearch(EVAL_KB_ID, item.query, new Float32Array(qVec), {
        topK: TOP_K,
        visibleDocIds,
      });
      break;
    }
    case "hybrid_rewrite": {
      const pool = await getMultiQueryPool(ctx, item, CANDIDATE_POOL_SIZE, visibleDocIds);
      chunks = pool.slice(0, TOP_K);
      break;
    }
    case "hybrid_rerank":
    case "graph_off": {
      const pool = await getMultiQueryPool(ctx, item, CANDIDATE_POOL_SIZE, visibleDocIds);
      const fx = ctx.rerank.items[item.id];
      chunks = applyRerankFixture(pool, fx?.orderedIndices ?? [], TOP_K);
      break;
    }
    case "graph_on": {
      const pool = await getMultiQueryPool(ctx, item, CANDIDATE_POOL_SIZE, visibleDocIds);
      const fx = ctx.rerank.items[item.id];
      const base = applyRerankFixture(pool, fx?.orderedIndices ?? [], TOP_K);
      // Exact call shape of src/lib/chat/answer-pipeline.ts line 249.
      chunks = graphRankChunks(EVAL_KB_ID, item.query, base).chunks;
      break;
    }
  }

  return {
    rankedChunkIds: toChunkIds(ctx, chunks),
    rankedScores: chunks.map((c) => c.score),
  };
}
