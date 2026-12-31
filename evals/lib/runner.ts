import { performance } from "node:perf_hooks";
import { visibleDocIdsFor } from "./acl";
import {
  abstentionAccuracy,
  chooseAbstentionThreshold,
  citationSupportAtK,
  isAbstaining,
  mean,
  ndcgAtK,
  percentile,
  recallAtK,
  reciprocalRank,
} from "./metrics";
import { CONTEXT_K, GROUP_DESCRIPTIONS, TOP_K, cosineSim, retrieveGroup, setupRetrieval } from "./retrieval";
import {
  GROUP_IDS,
  type Corpus,
  type Dataset,
  type EmbeddingsFixture,
  type GoldenItem,
  type GroupId,
  type OfflineResult,
  type QueryTrace,
  type RerankFixture,
  type RewritesFixture,
} from "./schema";

function fnv1a(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface SplitAssignment {
  devIds: string[];
  testIds: string[];
  splitOf: Map<string, "dev" | "test">;
}

/** Deterministic category-stratified 50/50 dev/test split (hash-sorted within category). */
export function splitDataset(items: readonly GoldenItem[]): SplitAssignment {
  const byCat = new Map<string, GoldenItem[]>();
  for (const it of items) {
    const list = byCat.get(it.category) ?? [];
    list.push(it);
    byCat.set(it.category, list);
  }
  const splitOf = new Map<string, "dev" | "test">();
  for (const [, list] of [...byCat.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...list].sort((a, b) => {
      const ha = fnv1a(`${a.id}:split-v1`);
      const hb = fnv1a(`${b.id}:split-v1`);
      return ha !== hb ? ha - hb : a.id.localeCompare(b.id);
    });
    sorted.forEach((it, i) => splitOf.set(it.id, i % 2 === 0 ? "dev" : "test"));
  }
  const devIds = items.filter((i) => splitOf.get(i.id) === "dev").map((i) => i.id).sort();
  const testIds = items.filter((i) => splitOf.get(i.id) === "test").map((i) => i.id).sort();
  return { devIds, testIds, splitOf };
}

interface RawGroupRun {
  traces: QueryTrace[];
  latenciesMs: number[];
}

async function runGroup(
  ctx: Awaited<ReturnType<typeof setupRetrieval>>,
  group: GroupId,
  items: readonly GoldenItem[],
  splitOf: Map<string, "dev" | "test">
): Promise<RawGroupRun> {
  // Warmup (untimed) so JIT/Map growth doesn't skew the first timed queries.
  for (const item of items.slice(0, 4)) {
    await retrieveGroup(ctx, group, item);
  }

  const traces: QueryTrace[] = [];
  const latenciesMs: number[] = [];
  for (const item of items) {
    const t0 = performance.now();
    const { rankedChunkIds, rankedScores } = await retrieveGroup(ctx, group, item);
    const latencyMs = performance.now() - t0;
    latenciesMs.push(latencyMs);

    const visibleDocIds = visibleDocIdsFor(ctx.corpus, item.principalUserId, item.workspaceId);
    const crossAclLeaks: string[] = [];
    for (const cid of rankedChunkIds) {
      const meta = ctx.byId.get(cid);
      if (!meta || !visibleDocIds.has(meta.docId)) crossAclLeaks.push(cid);
    }
    const forbiddenSet = new Set(item.forbiddenChunkIds);
    const forbiddenHits = rankedChunkIds.filter((cid) => forbiddenSet.has(cid));

    const topId = rankedChunkIds[0];
    const qVec = ctx.embeddings.queryVectors[item.id];
    const cVec = topId ? ctx.embeddings.chunkVectors[topId] : undefined;
    const topScoreCosine = topId && qVec && cVec ? cosineSim(qVec, cVec) : 0;

    const expectedAbstain = item.groundTruthChunkIds.length === 0;
    const hasGt = !expectedAbstain;
    traces.push({
      group,
      itemId: item.id,
      split: splitOf.get(item.id) ?? "test",
      expectedAbstain,
      abstained: false, // filled after dev-only threshold calibration
      topScoreCosine,
      rankedChunkIds,
      scores: rankedScores.map((s) => Number(s.toFixed(8))),
      recallAt10: hasGt ? recallAtK(rankedChunkIds, item.groundTruthChunkIds, TOP_K) : null,
      reciprocalRank: hasGt ? reciprocalRank(rankedChunkIds, item.groundTruthChunkIds, TOP_K) : null,
      ndcgAt10: hasGt ? ndcgAtK(rankedChunkIds, item.groundTruthChunkIds, TOP_K) : null,
      citationPrecisionAt5: hasGt ? citationSupportAtK(rankedChunkIds, item.groundTruthChunkIds, CONTEXT_K) : null,
      crossAclLeaks,
      forbiddenHits,
    });
  }

  return { traces, latenciesMs };
}

export async function runOfflineEvaluation(
  corpus: Corpus,
  dataset: Dataset,
  embeddings: EmbeddingsFixture,
  rewrites: RewritesFixture,
  rerank: RerankFixture
): Promise<OfflineResult> {
  const ctx = await setupRetrieval(corpus, embeddings, rewrites, rerank);
  const items = dataset.items;
  const split = splitDataset(items);

  const byCategory: Record<string, number> = {};
  for (const it of items) byCategory[it.category] = (byCategory[it.category] ?? 0) + 1;
  const byLang: Record<string, number> = {};
  for (const it of items) byLang[it.lang] = (byLang[it.lang] ?? 0) + 1;

  const groups = {} as OfflineResult["groups"];
  const allTraces: QueryTrace[] = [];

  for (const group of GROUP_IDS) {
    const raw = await runGroup(ctx, group, items, split.splitOf);
    const devTraces = raw.traces.filter((t) => t.split === "dev");
    const testTraces = raw.traces.filter((t) => t.split === "test");

    const threshold = chooseAbstentionThreshold(
      devTraces.map((t) => ({
        expectedAbstain: t.expectedAbstain,
        topScoreCosine: t.topScoreCosine,
        resultCount: t.rankedChunkIds.length,
      }))
    );

    for (const t of raw.traces) {
      t.abstained = isAbstaining(t.topScoreCosine, t.rankedChunkIds.length, threshold);
    }
    allTraces.push(...raw.traces);

    const gtTraces = raw.traces.filter((t) => t.recallAt10 !== null);
    const accOf = (list: QueryTrace[]) =>
      abstentionAccuracy(list.map((t) => ({ expectedAbstain: t.expectedAbstain, abstained: t.abstained })));

    const catStats: OfflineResult["groups"][GroupId]["byCategory"] = {};
    for (const cat of Object.keys(byCategory).sort()) {
      const inCat = gtTraces.filter((t) => {
        const it = items.find((i) => i.id === t.itemId);
        return it?.category === cat;
      });
      if (inCat.length === 0) continue;
      catStats[cat] = {
        count: inCat.length,
        recallAt10: mean(inCat.map((t) => t.recallAt10 ?? 0)),
        mrr: mean(inCat.map((t) => t.reciprocalRank ?? 0)),
        ndcgAt10: mean(inCat.map((t) => t.ndcgAt10 ?? 0)),
      };
    }

    groups[group] = {
      description: GROUP_DESCRIPTIONS[group],
      recallAt10: mean(gtTraces.map((t) => t.recallAt10 ?? 0)),
      mrr: mean(gtTraces.map((t) => t.reciprocalRank ?? 0)),
      ndcgAt10: mean(gtTraces.map((t) => t.ndcgAt10 ?? 0)),
      abstentionAccTest: accOf(testTraces),
      abstentionAccDev: accOf(devTraces),
      abstentionAccAll: accOf(raw.traces),
      citationSupportRate: mean(gtTraces.map((t) => t.citationPrecisionAt5 ?? 0)),
      meanReturnedCount: mean(raw.traces.map((t) => t.rankedChunkIds.length)),
      crossAclLeakCount: raw.traces.reduce((sum, t) => sum + t.crossAclLeaks.length, 0),
      crossAclForbiddenHitCount: raw.traces.reduce((sum, t) => sum + t.forbiddenHits.length, 0),
      retrievalLatencyMs: {
        p50: percentile(raw.latenciesMs, 50),
        p95: percentile(raw.latenciesMs, 95),
      },
      abstentionThreshold: threshold,
      evaluationItemCount: raw.traces.length,
      retrievalItemCount: gtTraces.length,
      devItemCount: devTraces.length,
      testItemCount: testTraces.length,
      byCategory: catStats,
    };
  }

  const off = groups.graph_off;
  const on = groups.graph_on;
  const recallDelta = on.recallAt10 - off.recallAt10;
  const mrrDelta = on.mrr - off.mrr;
  const ndcgDelta = on.ndcgAt10 - off.ndcgAt10;
  // Pre-declared decision rule: keep default off unless GraphRAG materially improves
  // ranking metrics (>0.01 absolute on MRR or nDCG@10 without hurting Recall@10).
  const enable = recallDelta >= 0 && (mrrDelta > 0.01 || ndcgDelta > 0.01);
  const defaultRecommendation: "keep_off" | "enable_on" = enable ? "enable_on" : "keep_off";
  const conclusion =
    `graph_on vs graph_off: Recall@10 ${off.recallAt10.toFixed(4)} -> ${on.recallAt10.toFixed(4)} ` +
    `(delta ${recallDelta.toFixed(4)}), MRR ${off.mrr.toFixed(4)} -> ${on.mrr.toFixed(4)} (delta ${mrrDelta.toFixed(4)}), ` +
    `nDCG@10 ${off.ndcgAt10.toFixed(4)} -> ${on.ndcgAt10.toFixed(4)} (delta ${ndcgDelta.toFixed(4)}). ` +
    (enable
      ? "Measured material gain exceeds the 0.01 threshold; enabling by default would be justified by this corpus."
      : "Measured change does not clear the pre-declared >0.01 materiality bar (and production graphRankChunks only re-orders the already-truncated topK list). Keeping default graphRag: false is supported by this data.");

  return {
    computedOffline: true,
    formulaNotes: {
      recallAt10: "Mean of |top10 ∩ GT| / |GT| over answerable items only (groundTruthChunkIds non-empty: semantic, table, pdf_structured, prompt_injection). no_answer and cross_acl have empty GT and are excluded from Recall/MRR/nDCG.",
      mrr: "Mean reciprocal rank of first ground-truth chunk within top-10 over answerable items (0 if none).",
      ndcgAt10: "Mean binary-relevance nDCG@10 = DCG/IDCG with DCG = sum_{r=1..10} rel_r / log2(r+1) and IDCG = sum_{r=1..min(|GT|,10)} 1/log2(r+1), over answerable items.",
      abstentionAccuracy:
        "Rule: abstain iff resultCount == 0 OR cosineSim(queryVector, top1ReturnedChunkVector) < threshold. Threshold is calibrated on the DEV split only (category-stratified 50% hash split) maximizing dev abstention accuracy (tie-break: fewest false abstentions on answerable dev items, then smaller threshold). Headline abstentionAccTest is measured on the held-out TEST split; Dev and All are also reported. Expected abstain = groundTruthChunkIds.length == 0 (true for no_answer and cross_acl, false for answerable categories including prompt_injection).",
      citationSupportRate:
        "Mean annotated-support citation precision@5 over answerable items: |top5 ∩ GT| / min(5, |ranked|), where |ranked| is the number of chunks actually returned by the group (NOT padded to 5). Measures fraction of the returned top-5 context slots occupied by annotated support chunks. Since P1-6b, applyRerankIndices appends LLM-omitted candidates in original relative order (up to topK), so hybrid_rerank/graph_* return meanReturnedCount ~9.92 (same full pool as hybrid) instead of the old ~4.2. NOT NLI faithfulness and not a claim-level entailment judge; generator claim-evidence lexical check in generator.ts is a separate answer-side check not measured here. no_answer / cross_acl items are excluded from this average.",
      crossAclLeakCount:
        "Total count of returned top-10 chunk occurrences (across all items) whose docId is not visible to item.principalUserId at item.workspaceId under decideDocAccess. crossAclForbiddenHitCount additionally counts any occurrence of item.forbiddenChunkIds (empty for non-cross_acl items). Target 0 in every group; ACL visibleDocIds filter is applied before topK truncation and before rerank candidate pool truncation.",
      retrievalLatencyMs:
        "Local offline pipeline wall-clock per query (performance.now() around retrieval incl. fixture lookup & local RRF/rerank/graph reorder, excluding live LLM API round-trips for rewrite/rerank). Latency varies run-to-run; all other offline fields are deterministic.",
      liveGeneration:
        "liveGeneration section is imported from evals/results/live-generation.json recorded by a real streaming LLM run (EVAL_LIVE=1 npx tsx evals/run.ts). It is NOT re-executed in offline runs; the committed archive predates the P1-6b reranker/token-budget/relevance-refusal/citation-governance changes and therefore reflects pre-change generation behavior.",
    },
    corpus: {
      documentCount: corpus.docs.length,
      chunkCount: corpus.docs.reduce((s, d) => s + d.chunks.length, 0),
      injectionDocCount: corpus.docs.filter((d) => d.containsInjection).length,
    },
    dataset: {
      itemCount: items.length,
      byCategory,
      byLang,
      retrievalItemCount: items.filter((i) => i.groundTruthChunkIds.length > 0).length,
      nonAnswerableItemCount: items.filter((i) => i.groundTruthChunkIds.length === 0).length,
      devItemCount: split.devIds.length,
      testItemCount: split.testIds.length,
    },
    splits: { devIds: split.devIds, testIds: split.testIds },
    groups,
    graphRagComparison: {
      baseGroup: "graph_off",
      onGroup: "graph_on",
      recallAt10Delta: recallDelta,
      mrrDelta: mrrDelta,
      ndcgAt10Delta: ndcgDelta,
      defaultRecommendation,
      conclusion,
    },
    traces: allTraces,
  };
}

/** Deep comparison key ignoring non-deterministic timing measurements. */
export function offlineDeterministicProjection(result: OfflineResult): unknown {
  return {
    formulaNotes: result.formulaNotes,
    corpus: result.corpus,
    dataset: result.dataset,
    splits: result.splits,
    groups: Object.fromEntries(
      Object.entries(result.groups).map(([g, s]) => {
        const { retrievalLatencyMs: _ignored, ...rest } = s;
        return [g, rest];
      })
    ),
    graphRagComparison: result.graphRagComparison,
    traces: result.traces,
  };
}
