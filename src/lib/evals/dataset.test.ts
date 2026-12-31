import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearBM25Kb, indexBM25, searchBM25 } from "@/lib/rag/bm25";
import { corpusSchema, datasetSchema, type Corpus, type Dataset } from "../../../evals/lib/schema";
import { canPrincipalViewDoc, visibleDocIdsFor } from "../../../evals/lib/acl";

function loadJson(rel: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../evals/${rel}`, import.meta.url), "utf8"));
}

const KB_TEST_ID = "kb_eval_dataset_integrity_test";

describe("offline eval dataset & corpus integrity", () => {
  let corpus: Corpus;
  let dataset: Dataset;

  beforeAll(() => {
    corpus = corpusSchema.parse(loadJson("dataset/corpus.json"));
    dataset = datasetSchema.parse(loadJson("dataset/dataset.json"));
    clearBM25Kb(KB_TEST_ID);
    for (const doc of corpus.docs) {
      indexBM25(
        KB_TEST_ID,
        doc.id,
        doc.name,
        doc.chunks.map((c) => c.text)
      );
    }
  });

  afterAll(() => {
    clearBM25Kb(KB_TEST_ID);
  });

  it("validates zod schemas, sizes, category coverage, and unique IDs", () => {
    expect(dataset.items.length).toBeGreaterThanOrEqual(60);
    expect(dataset.items.length).toBeLessThanOrEqual(100);

    const byCat = new Map<string, number>();
    const byLang = new Map<string, number>();
    for (const item of dataset.items) {
      byCat.set(item.category, (byCat.get(item.category) ?? 0) + 1);
      byLang.set(item.lang, (byLang.get(item.lang) ?? 0) + 1);
    }
    expect((byCat.get("pdf_structured") ?? 0) + (byCat.get("table") ?? 0)).toBeGreaterThanOrEqual(10);
    expect(byLang.get("zh") ?? 0).toBeGreaterThanOrEqual(20);
    expect(byLang.get("en") ?? 0).toBeGreaterThanOrEqual(20);
    expect(byCat.get("no_answer") ?? 0).toBeGreaterThanOrEqual(10);
    expect(byCat.get("cross_acl") ?? 0).toBeGreaterThanOrEqual(6);
    expect(byCat.get("prompt_injection") ?? 0).toBeGreaterThanOrEqual(4);
    expect(corpus.docs.filter((d) => d.containsInjection).length).toBeGreaterThanOrEqual(3);

    const chunkTotal = corpus.docs.reduce((s, d) => s + d.chunks.length, 0);
    expect(chunkTotal).toBeGreaterThanOrEqual(120);
    expect(chunkTotal).toBeLessThanOrEqual(200);
    expect(corpus.docs.length).toBeGreaterThanOrEqual(20);
    expect(corpus.docs.length).toBeLessThanOrEqual(30);

    expect(new Set(dataset.items.map((i) => i.id)).size).toBe(dataset.items.length);
    expect(new Set(corpus.docs.map((d) => d.id)).size).toBe(corpus.docs.length);
    const allChunkIds = corpus.docs.flatMap((d) => d.chunks.map((c) => c.id));
    expect(new Set(allChunkIds).size).toBe(allChunkIds.length);
  });

  it("all GT chunks exist and are viewable by the item principal; cross_acl forbidden chunks are NOT viewable", () => {
    const chunkDoc = new Map<string, Corpus["docs"][number]>();
    for (const doc of corpus.docs) {
      for (const c of doc.chunks) chunkDoc.set(c.id, doc);
    }

    for (const item of dataset.items) {
      for (const gt of item.groundTruthChunkIds) {
        const doc = chunkDoc.get(gt);
        expect(doc, `${item.id} GT ${gt} must exist`).toBeDefined();
        if (!doc) continue;
        expect(
          canPrincipalViewDoc(corpus, doc, item.principalUserId, item.workspaceId),
          `${item.id}: GT chunk ${gt} must be viewable by principal`
        ).toBe(true);
      }
      for (const bad of item.forbiddenChunkIds) {
        const doc = chunkDoc.get(bad);
        expect(doc, `${item.id} forbidden ${bad} must exist`).toBeDefined();
        if (!doc) continue;
        expect(
          canPrincipalViewDoc(corpus, doc, item.principalUserId, item.workspaceId),
          `${item.id}: forbidden chunk ${bad} must NOT be viewable by principal`
        ).toBe(false);
      }
    }
  });

  it("ACL cross_acl negatives are non-vacuous: unfiltered BM25 leaks forbidden chunks that ACL-filtered BM25 never returns", () => {
    const crossItems = dataset.items.filter((i) => i.category === "cross_acl");
    let unfilteredForbiddenHits = 0;
    for (const item of crossItems) {
      const forbidden = new Set(item.forbiddenChunkIds);
      const unfiltered = searchBM25(KB_TEST_ID, item.query, 10);
      // Map back to chunk IDs via corpus doc chunk order
      for (const hit of unfiltered) {
        const doc = corpus.docs.find((d) => d.id === hit.docId);
        const cid = doc?.chunks[hit.chunkIndex]?.id;
        if (cid && forbidden.has(cid)) unfilteredForbiddenHits++;
      }

      const visible = visibleDocIdsFor(corpus, item.principalUserId, item.workspaceId);
      const filtered = searchBM25(KB_TEST_ID, item.query, 10, visible);
      for (const hit of filtered) {
        expect(visible.has(hit.docId)).toBe(true);
        const doc = corpus.docs.find((d) => d.id === hit.docId);
        const cid = doc?.chunks[hit.chunkIndex]?.id;
        expect(cid ? forbidden.has(cid) : false).toBe(false);
      }
    }
    // Proves the private/restricted docs genuinely contain high-lexical-overlap answers
    // (so an ACL regression would actually leak them) rather than unrelated filler.
    expect(unfilteredForbiddenHits).toBeGreaterThan(0);
  });
});
