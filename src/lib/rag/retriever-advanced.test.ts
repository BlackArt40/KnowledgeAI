// Retriever orchestration beyond the happy path — multi-query
// RRF fusion, candidate pool sizing, parent-context expansion (with
// deduplication) and the failure path that marks the RAG metric as failed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RetrievedChunk } from "./types";

const fixture: Record<string, RetrievedChunk[]> = {};

vi.mock("@/lib/llm/provider", () => ({
  embedText: vi.fn(async (t: string) => new Float32Array([t.length, 1])),
}));
vi.mock("./query-rewrite", () => ({
  rewriteQuery: vi.fn(async (q: string) => (q === "multi" ? ["q1", "q2"] : [q])),
}));
const defaultRewrite = async (q: string) => (q === "multi" ? ["q1", "q2"] : [q]);
vi.mock("./reranker", () => ({
  rerank: vi.fn(async (_q: string, cands: RetrievedChunk[], topK: number) => cands.slice(0, topK)),
}));
vi.mock("./hybrid-search", () => ({
  hybridSearch: vi.fn(async (_kb: string, q: string) => fixture[q] ?? []),
}));
vi.mock("./indexer", () => ({
  getParentText: vi.fn(() => null),
}));
vi.mock("@/lib/observability/metrics", () => ({
  recordRag: vi.fn(),
}));

import { retrieve } from "./retriever";
import { rerank } from "./reranker";
import { hybridSearch } from "./hybrid-search";
import { rewriteQuery } from "./query-rewrite";
import { getParentText } from "./indexer";
import { recordRag } from "@/lib/observability/metrics";

function chunk(docId: string, chunkIndex = 0): RetrievedChunk {
  return { docId, docName: `${docId}.md`, chunkIndex, text: `${docId}#${chunkIndex}`, score: 0.1 };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(fixture)) delete fixture[k];
  delete process.env.RERANK_CANDIDATES;
});

afterEach(() => {
  delete process.env.RERANK_CANDIDATES;
});

describe("multi-query fusion", () => {
  it("fuses results from every rewritten query via RRF and deduplicates chunks", async () => {
    fixture.q1 = [chunk("a"), chunk("b")];
    fixture.q2 = [chunk("a"), chunk("c")];

    const out = await retrieve("kb", "multi", 3);

    // "a" appears at rank 0 in both lists -> highest fused score, and only once.
    expect(out.map((c) => c.docId)).toEqual(["a", "b", "c"]);
    expect(out.filter((c) => c.docId === "a")).toHaveLength(1);
    expect(out[0].score).toBeCloseTo(2 / 61, 5);
  });

  it("passes kbId and permission context scope to rerank", async () => {
    fixture.single = [chunk("a"), chunk("b"), chunk("c")];
    const visible = new Set(["a", "b", "c"]);
    await retrieve("kb-scope", "single", 2, visible);
    expect(rerank).toHaveBeenCalledWith(
      "single",
      expect.any(Array),
      2,
      { scope: { kbId: "kb-scope", visibleDocIds: visible } }
    );

    await retrieve("kb-scope", "single", 2);
    expect(rerank).toHaveBeenLastCalledWith(
      "single",
      expect.any(Array),
      2,
      { scope: { kbId: "kb-scope" } }
    );
  });

  it("asks hybrid search for the larger of the candidate pool and topK", async () => {
    fixture.single = [chunk("a")];
    process.env.RERANK_CANDIDATES = "7";

    await retrieve("kb", "single", 2);

    expect(hybridSearch).toHaveBeenCalledWith("kb", "single", expect.any(Float32Array), { topK: 7 });
  });

  it("falls back to 20 candidates for an invalid RERANK_CANDIDATES value", async () => {
    fixture.single = [chunk("a")];
    process.env.RERANK_CANDIDATES = "nope";

    await retrieve("kb", "single", 2);

    expect(hybridSearch).toHaveBeenCalledWith("kb", "single", expect.any(Float32Array), { topK: 20 });
  });

  it("skips vector recall when the query vector lives in another embedding space", async () => {
    fixture.single = [chunk("a")];
    // mock 的 embedText 返回长度 2 的向量；把 KB 记录成 1536 维 => 跨空间
    globalThis.__KAI_KB_EMBED_SPACE__ = new Map([
      ["kb-space-mismatch", { dim: 1536, model: "text-embedding-3-small", at: Date.now() }],
    ]);

    await retrieve("kb-space-mismatch", "single", 2);

    expect(hybridSearch).toHaveBeenCalledWith("kb-space-mismatch", "single", expect.any(Float32Array), {
      topK: 20,
      skipVector: true,
    });
  });
});

describe("parent-context expansion", () => {
  it("replaces child text with parent text and keeps chunks without a parent", async () => {
    fixture.single = [chunk("a", 0), chunk("b", 0)];
    vi.mocked(getParentText).mockImplementation((_kb, docId) =>
      docId === "a" ? "父级上下文全文" : null
    );

    const out = await retrieve("kb", "single", 2);

    expect(out.find((c) => c.docId === "a")?.text).toBe("父级上下文全文");
    expect(out.find((c) => c.docId === "b")?.text).toBe("b#0");
  });

  it("emits a duplicated chunk only once", async () => {
    fixture.single = [chunk("a", 0), chunk("a", 0)];
    vi.mocked(getParentText).mockReturnValue("父级上下文全文");

    const out = await retrieve("kb", "single", 2);

    expect(out).toHaveLength(1);
  });
});

describe("failure handling", () => {
  it("rethrows and records the RAG call as failed", async () => {
    fixture.single = [chunk("a")];
    vi.mocked(hybridSearch).mockRejectedValueOnce(new Error("vector store down"));

    await expect(retrieve("kb", "single", 2)).rejects.toThrow("vector store down");
    expect(recordRag).toHaveBeenCalledWith(expect.any(Number), true);
  });

  it("records a successful call", async () => {
    fixture.single = [chunk("a")];

    await retrieve("kb", "single", 2);

    expect(recordRag).toHaveBeenCalledWith(expect.any(Number), false);
  });
});

describe("rewrite latency budget（2026-12-12 模拟实测：串行等改写曾让首响应膨胀到 ~14s）", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => {
    delete process.env.QUERY_REWRITE_BUDGET_MS;
    vi.mocked(rewriteQuery).mockImplementation(defaultRewrite);
  });

  afterEach(() => {
    delete process.env.QUERY_REWRITE_BUDGET_MS;
    vi.mocked(rewriteQuery).mockImplementation(defaultRewrite);
  });

  it("改写超预算：立即用原查询单路检索，不等慢改写", async () => {
    fixture["slow-query"] = [chunk("a"), chunk("b")];
    vi.mocked(rewriteQuery).mockImplementation(
      () => new Promise((r) => setTimeout(() => r(["改写后"]), 300))
    );
    process.env.QUERY_REWRITE_BUDGET_MS = "30";

    const t0 = Date.now();
    const out = await retrieve("kb", "slow-query", 2);

    expect(Date.now() - t0).toBeLessThan(200); // 不等 300ms 的慢改写
    expect(out.map((c) => c.docId)).toEqual(["a", "b"]); // 单路结果
    expect(hybridSearch).toHaveBeenCalledWith("kb", "slow-query", expect.any(Float32Array), expect.anything());
  });

  it("改写预算内返回：仍走多路融合", async () => {
    fixture.q1 = [chunk("a")];
    fixture.q2 = [chunk("b")];
    vi.mocked(rewriteQuery).mockImplementation(async () => {
      await sleep(50);
      return ["q1", "q2"];
    });
    process.env.QUERY_REWRITE_BUDGET_MS = "1000";

    const out = await retrieve("kb", "multi", 2);

    expect(out.map((c) => c.docId)).toEqual(["a", "b"]); // 两路融合
  });

  it("预算为 0：完全不等待改写（改写转后台供缓存复用）", async () => {
    fixture.single = [chunk("a")];
    vi.mocked(rewriteQuery).mockImplementation(() => new Promise(() => {})); // 永不 resolve

    process.env.QUERY_REWRITE_BUDGET_MS = "0";
    const t0 = Date.now();
    const out = await retrieve("kb", "single", 1);

    expect(Date.now() - t0).toBeLessThan(150);
    expect(out.map((c) => c.docId)).toEqual(["a"]);
    expect(rewriteQuery).toHaveBeenCalled(); // 仍在后台发起
  });
});
