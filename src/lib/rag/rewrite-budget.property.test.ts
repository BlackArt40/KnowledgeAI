// 属性测试（PR #196 bug）：改写（rewrite）与预算竞速的门控不变量。
//
// 不变量：
//   1. 改写超过 QUERY_REWRITE_BUDGET_MS 未返回 → 检索只用原查询单路发起，
//      绝不等待慢改写（修复前串行等待曾让首响应膨胀到 ~14s）。
//   2. 改写预算内返回 → 原查询 + 全部改写各自发起一路检索（多路融合不丢）。
// 反例历史：retriever 串行 `await rewriteQuery()`，中转 LLM 往返 4.7s 直接累加
// 到用户首 token 前。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const mocks = vi.hoisted(() => ({
  rewriteQuery: vi.fn(),
  hybridSearch: vi.fn(),
}));

vi.mock("@/lib/llm/provider", () => ({
  embedText: vi.fn(async (t: string) => new Float32Array([t.length, 1])),
}));
vi.mock("./query-rewrite", () => ({ rewriteQuery: mocks.rewriteQuery }));
vi.mock("./reranker", () => ({
  rerank: vi.fn(async (_q: string, cands: unknown[], topK: number) => cands.slice(0, topK)),
}));
vi.mock("./hybrid-search", () => ({ hybridSearch: mocks.hybridSearch }));
vi.mock("./indexer", () => ({ getParentText: vi.fn(() => null) }));
vi.mock("@/lib/observability/metrics", () => ({ recordRag: vi.fn() }));

import { retrieve } from "./retriever";
import type { RetrievedChunk } from "./types";

/** 用随机 docId/chunkIndex 生成候选，覆盖去重键的任意取值。 */
function rows(seeds: Array<{ doc: string; idx: number }>): RetrievedChunk[] {
  return seeds.map(({ doc, idx }) => ({
    docId: doc,
    docName: `${doc}.md`,
    chunkIndex: idx,
    text: `${doc}#${idx}`,
    score: 0.5,
  }));
}

const seedArb = fc.array(
  fc.record({
    doc: fc.string({ minLength: 1, maxLength: 6 }).filter((s) => s.trim().length > 0),
    idx: fc.nat({ max: 5 }),
  }),
  { minLength: 0, maxLength: 5 }
);

beforeEach(() => {
  mocks.hybridSearch.mockReset();
  mocks.rewriteQuery.mockReset();
  delete process.env.QUERY_REWRITE_BUDGET_MS;
});

afterEach(() => {
  delete process.env.QUERY_REWRITE_BUDGET_MS;
});

describe("rewrite budget property（预算熔断门控）", () => {
  it("∀ 任意查询/候选：改写永不返回时只发起原查询单路，且不死等", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
        fc.integer({ min: 1, max: 5 }),
        seedArb,
        async (query, topK, seeds) => {
          // fc 的多轮 run 之间不会重跑 beforeEach：每轮必须自行清空调用记录
          mocks.hybridSearch.mockClear();
          mocks.hybridSearch.mockImplementation(async () => rows(seeds));
          // 永不 resolve：等价于慢到比预算还久
          mocks.rewriteQuery.mockImplementation(() => new Promise<string[]>(() => {}));
          process.env.QUERY_REWRITE_BUDGET_MS = "1";

          const startedAt = Date.now();
          const out = await retrieve("kb", query, topK);
          const elapsed = Date.now() - startedAt;

          // 熔断生效：没有等那个永不返回的改写
          expect(elapsed).toBeLessThan(1_000);
          // 只发起一次检索，且查询就是原查询
          expect(mocks.hybridSearch).toHaveBeenCalledTimes(1);
          expect(mocks.hybridSearch.mock.calls[0][1]).toBe(query);
          // 结果仍来自该路候选，长度受 topK 约束
          expect(out.length).toBeLessThanOrEqual(topK);
        }
      ),
      { numRuns: 20 }
    );
  });

  it("∀ 任意改写路数：预算内返回则每路各发起一次检索（多路融合不丢）", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.string({ minLength: 1, maxLength: 8 }), { minLength: 0, maxLength: 3 }),
        async (topK, rewrites) => {
          mocks.hybridSearch.mockClear();
          mocks.hybridSearch.mockImplementation(async () => []);
          mocks.rewriteQuery.mockResolvedValue(["原查询", ...rewrites]);
          // 1ms 预算：改写的 Promise 在同一轮 microtask 内已 resolve，必然先赢
          process.env.QUERY_REWRITE_BUDGET_MS = "1";

          await retrieve("kb", "原查询", topK);

          expect(mocks.hybridSearch).toHaveBeenCalledTimes(1 + rewrites.length);
        }
      ),
      { numRuns: 20 }
    );
  });
});
