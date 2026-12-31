import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  corpusSchema,
  datasetSchema,
  embeddingsFixtureSchema,
  latestResultSchema,
  rerankFixtureSchema,
  rewritesFixtureSchema,
  GROUP_IDS,
  type Corpus,
  type Dataset,
  type LatestResult,
  type OfflineResult,
} from "../../../evals/lib/schema";
import { offlineDeterministicProjection, runOfflineEvaluation } from "../../../evals/lib/runner";
import { getRerankPool, setupRetrieval } from "../../../evals/lib/retrieval";

function load(rel: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../evals/${rel}`, import.meta.url), "utf8"));
}

describe("offline runner smoke & committed determinism", () => {
  let corpus: Corpus;
  let dataset: Dataset;
  let committed: LatestResult;
  let fresh: OfflineResult;

  beforeAll(async () => {
    corpus = corpusSchema.parse(load("dataset/corpus.json"));
    dataset = datasetSchema.parse(load("dataset/dataset.json"));
    const embeddings = embeddingsFixtureSchema.parse(load("fixtures/embeddings.json"));
    const rewrites = rewritesFixtureSchema.parse(load("fixtures/rewrites.json"));
    const rerank = rerankFixtureSchema.parse(load("fixtures/rerank.json"));
    committed = latestResultSchema.parse(load("results/latest.json"));

    fresh = await runOfflineEvaluation(corpus, dataset, embeddings, rewrites, rerank);

    // Verify recorded rerank candidate pools still match exact runtime pools (order-sensitive)
    const ctx = await setupRetrieval(corpus, embeddings, rewrites, rerank);
    for (const item of dataset.items) {
      const pool = await getRerankPool(ctx, item);
      const ids = pool
        .map((c) => ctx.byDocKey.get(`${c.docId}::${c.chunkIndex}`))
        .filter((x): x is string => typeof x === "string");
      expect(ids, `rerank pool mismatch for ${item.id}`).toEqual(rerank.items[item.id].inputChunkIds);
    }
  }, 60_000);

  it("runs all 7 groups with zero cross-permission leakage and committed-deterministic metrics", () => {
    for (const g of GROUP_IDS) {
      expect(fresh.groups[g].crossAclLeakCount, `${g} cross_acl_leak_count`).toBe(0);
      expect(fresh.groups[g].crossAclForbiddenHitCount, `${g} forbidden hits`).toBe(0);
      expect(fresh.groups[g].retrievalItemCount).toBeGreaterThanOrEqual(50);
    }
    // Offline projection (everything except wall-clock retrievalLatencyMs) must match latest.json exactly.
    expect(offlineDeterministicProjection(fresh)).toEqual(offlineDeterministicProjection(committed.offline));
  });
});
