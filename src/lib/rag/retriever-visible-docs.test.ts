// P0-2: visibleDocIds pushdown on REAL retrieve / hybridSearch / BM25 / memory vector store.
// No vi.mock of retriever, hybrid-search, vector-index or bm25 — uses real indexes.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retrieve } from "./retriever";
import { hybridSearch } from "./hybrid-search";
import { indexDocument } from "./indexer";
import { search, clearKb } from "./vector-index";
import { searchBM25 } from "./bm25";
import { embed } from "@/lib/llm/embeddings";
import { getKbStore } from "@/lib/kb/state";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

const KB = "acl-retrieve-real-kb";
const settings: KbSettings = {
  chunkSize: 220,
  chunkOverlap: 0,
  embeddingModel: "local",
  topK: 3,
};

const QUERY = "财务预算审批流程";
const PRIVATE_IDS: string[] = [];
const PUBLIC_IDS: string[] = [];

function makeDoc(id: string, content: string, uploadedAt: number): KbDocument {
  return {
    id,
    kbId: KB,
    name: `${id}.md`,
    type: "markdown",
    size: content.length,
    status: "ready",
    progress: 100,
    chunks: 1,
    content,
    uploadedAt,
  };
}

beforeAll(async () => {
  await clearKb(KB);
  const kbStore = getKbStore();
  kbStore.seeded = true;
  const base = 1_700_000_000_000;

  // 5 private docs with dense keyword overlap -> rank highest on unfiltered retrieval.
  for (let i = 0; i < 5; i++) {
    const id = `acl-priv-${i}`;
    PRIVATE_IDS.push(id);
    const content =
      `TOP_SECRET_CANARY_${i} ${QUERY}${QUERY}${QUERY}${QUERY} 内部机密报价估值 ${QUERY}。` +
      `老板专属未公开并购底价与财务预算审批流程细则，绝不外传。`.repeat(3);
    const d = makeDoc(id, content, base + i * 1000);
    kbStore.docs.set(id, d);
    await indexDocument(d, settings);
  }

  // 4 public docs matching the query more weakly.
  for (let i = 0; i < 4; i++) {
    const id = `acl-pub-${i}`;
    PUBLIC_IDS.push(id);
    const content = `公开资料第${i}号：${QUERY}合规指南摘要，面向全体成员开放查阅，提供通用规则说明与指引。`;
    const d = makeDoc(id, content, base + 10_000 + i * 1000);
    kbStore.docs.set(id, d);
    await indexDocument(d, settings);
  }
});

afterAll(async () => {
  await clearKb(KB);
  const kbStore = getKbStore();
  for (const d of [...kbStore.docs.values()]) {
    if (d.kbId === KB) kbStore.docs.delete(d.id);
  }
});

describe("retrieve with visibleDocIds (real BM25 + memory vector index, no retrieve mock)", () => {
  it("sanity: unfiltered legacy retrieve ranks private docs into topK", async () => {
    const unfiltered = await retrieve(KB, QUERY, 3);
    expect(unfiltered.length).toBe(3);
    expect(unfiltered.some((r) => r.text.includes("TOP_SECRET_CANARY"))).toBe(true);
  });

  it("member visibleDocIds fills topK=3 with ONLY visible docs and zero secret text", async () => {
    const visible = new Set(PUBLIC_IDS);
    const out = await retrieve(KB, QUERY, 3, visible);

    // Private docs are denser matches: if filtering happened AFTER topK slice,
    // we would get 0 or 1 result instead of a full page of 3 visible docs.
    expect(out).toHaveLength(3);
    expect(out.every((r) => visible.has(r.docId))).toBe(true);
    expect(out.every((r) => !r.text.includes("TOP_SECRET_CANARY"))).toBe(true);
    expect(out.every((r) => PUBLIC_IDS.includes(r.docId))).toBe(true);
  });

  it("owner visibleDocIds (all docs) still retrieves own private docs", async () => {
    const allDocs = new Set([...PRIVATE_IDS, ...PUBLIC_IDS]);
    const out = await retrieve(KB, QUERY, 3, allDocs);
    expect(out.length).toBeGreaterThan(0);
    expect(out.some((r) => r.text.includes("TOP_SECRET_CANARY"))).toBe(true);
  });

  it("empty visibleDocIds short-circuits to [] (never falls back to unfiltered search)", async () => {
    expect(await retrieve(KB, QUERY, 3, new Set())).toEqual([]);
    expect(await hybridSearch(KB, QUERY, embed(QUERY), { topK: 3, visibleDocIds: new Set() })).toEqual([]);
    expect(searchBM25(KB, QUERY, 5, new Set())).toEqual([]);
  });

  it("BM25 and vector store apply visibleDocIds BEFORE truncating to topK", async () => {
    // Only one low-scoring doc is visible: topK=1 must return THAT doc, not [].
    const onlyLast = new Set([PUBLIC_IDS[3]]);
    const bmHits = searchBM25(KB, QUERY, 1, onlyLast);
    expect(bmHits).toHaveLength(1);
    expect(bmHits[0].docId).toBe(PUBLIC_IDS[3]);

    const vecHits = await search(KB, embed(QUERY), 1, onlyLast);
    expect(vecHits).toHaveLength(1);
    expect(vecHits[0].docId).toBe(PUBLIC_IDS[3]);
  });

  it("intersects visibleDocIds with hybridSearch docIdFilter and createdAfter", async () => {
    const visible = new Set(PUBLIC_IDS);
    const filtered = await hybridSearch(KB, QUERY, embed(QUERY), {
      topK: 5,
      docIdFilter: [PUBLIC_IDS[0], PRIVATE_IDS[0]],
      visibleDocIds: visible,
    });
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((r) => r.docId === PUBLIC_IDS[0])).toBe(true);

    // createdAfter boundary between public docs (uploadedAt base + 10000 + i*1000).
    const base = 1_700_000_000_000 + 10_000;
    const recentOnly = await hybridSearch(KB, QUERY, embed(QUERY), {
      topK: 10,
      createdAfter: base + 1500,
      visibleDocIds: new Set([PUBLIC_IDS[0], PUBLIC_IDS[2], PUBLIC_IDS[3]]),
    });
    expect(recentOnly.every((r) => r.docId === PUBLIC_IDS[2] || r.docId === PUBLIC_IDS[3])).toBe(true);
    expect(recentOnly.length).toBeGreaterThan(0);
  });
});
