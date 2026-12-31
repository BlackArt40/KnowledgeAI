import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recallAtK } from "../../../evals/lib/metrics";
import {
  corpusSchema,
  datasetSchema,
  embeddingsFixtureSchema,
  rerankFixtureSchema,
  rewritesFixtureSchema,
} from "../../../evals/lib/schema";
import { canPrincipalViewDoc } from "../../../evals/lib/acl";

function loadFixture(rel: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../evals/${rel}`, import.meta.url), "utf8"));
}

function l2Norm(v: readonly number[]): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

describe("committed fixture integrity & semantic paraphrase sanity", () => {
  const corpus = corpusSchema.parse(loadFixture("dataset/corpus.json"));
  const dataset = datasetSchema.parse(loadFixture("dataset/dataset.json"));
  const emb = embeddingsFixtureSchema.parse(loadFixture("fixtures/embeddings.json"));
  const rewrites = rewritesFixtureSchema.parse(loadFixture("fixtures/rewrites.json"));
  const rerank = rerankFixtureSchema.parse(loadFixture("fixtures/rerank.json"));

  it("has consistent non-zero vector dimensions and complete coverage of chunks, queries, and rewrites", () => {
    expect(emb.dimensions).toBe(768);
    expect(emb.model).toContain("multilingual-e5");
    const allChunks = corpus.docs.flatMap((d) => d.chunks.map((c) => c.id));
    expect(Object.keys(emb.chunkVectors).sort()).toEqual([...allChunks].sort());
    for (const id of allChunks) {
      const v = emb.chunkVectors[id];
      expect(v).toHaveLength(emb.dimensions);
      expect(v.every((x) => Number.isFinite(x))).toBe(true);
      expect(l2Norm(v)).toBeGreaterThan(0.95);
    }
    for (const item of dataset.items) {
      const qv = emb.queryVectors[item.id];
      expect(qv).toHaveLength(emb.dimensions);
      expect(l2Norm(qv)).toBeGreaterThan(0.95);

      const rw = rewrites.items[item.id]?.rewrites ?? [];
      expect(rw.length).toBeGreaterThan(0);
      if (rw.length > 0) {
        const rVecs = emb.rewriteVectors[item.id] ?? [];
        expect(rVecs.length).toBe(rw.length);
        for (const rv of rVecs) {
          expect(rv).toHaveLength(emb.dimensions);
          expect(l2Norm(rv)).toBeGreaterThan(0.95);
        }
      }
      expect(rerank.items[item.id]).toBeDefined();
      expect(rerank.items[item.id].inputChunkIds.length).toBeLessThanOrEqual(rerank.candidatePoolSize);
    }
  });

  it("retrieves paraphrase ground truth via pure semantic vector similarity (low-token-overlap sanity)", () => {
    // Evaluate pure dense retrieval (no BM25 keywords) with fixture vectors over ACL-visible chunks.
    const chunkMeta = new Map<string, { text: string; docId: string }>();
    for (const d of corpus.docs) {
      for (const c of d.chunks) chunkMeta.set(c.id, { text: c.text, docId: d.id });
    }

    const semanticItems = dataset.items.filter((i) => i.category === "semantic");
    const recalls: number[] = [];
    for (const item of semanticItems) {
      const qv = emb.queryVectors[item.id];
      const scored: Array<{ id: string; s: number }> = [];
      for (const [cid, meta] of chunkMeta) {
        const doc = corpus.docs.find((d) => d.id === meta.docId);
        if (!doc || !canPrincipalViewDoc(corpus, doc, item.principalUserId, item.workspaceId)) continue;
        scored.push({ id: cid, s: dot(qv, emb.chunkVectors[cid] ?? []) });
      }
      scored.sort((a, b) => b.s - a.s);
      recalls.push(recallAtK(scored.map((x) => x.id), item.groundTruthChunkIds, 10));
    }
    const meanRecall = recalls.reduce((a, b) => a + b, 0) / recalls.length;
    expect(recalls.filter((r) => r > 0).length).toBeGreaterThan(0);
    // Strong paraphrase overlap sanity: dense-only top-10 recall on semantic paraphrases should be substantial.
    expect(meanRecall).toBeGreaterThanOrEqual(0.5);
  });
});
