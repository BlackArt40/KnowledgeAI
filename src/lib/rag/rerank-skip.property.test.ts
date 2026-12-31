// 属性测试（PR #196 bug）：rerank 在候选数 ≤ topK 时必须零 LLM 调用且原序返回。
//
// 不变量：排序只在候选数 > topK 时有增益——全部候选都会入选，重排只改变顺序。
// 修复前（2026-12-12 用户模拟实测）2 候选 topK=5 也发起一次 LLM 往返，白烧 ~5s。
import { beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const mocks = vi.hoisted(() => ({
  isLLMEnabled: vi.fn(async () => true),
  // 覆盖 property 的 n 上界（12）：parseIndexList 会过滤越界索引，
  // 给足索引才能让「结果长度 == min(n, topK)」在该属性下可断言
  chatComplete: vi.fn(async () => "[0,1,2,3,4,5,6,7,8,9,10,11]"),
  llmLabel: vi.fn(async () => "prop-model"),
}));

vi.mock("@/lib/llm/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm/provider")>();
  return {
    ...actual,
    isLLMEnabled: mocks.isLLMEnabled,
    chatComplete: mocks.chatComplete,
    llmLabel: mocks.llmLabel,
  };
});

import { rerank, __test } from "./reranker";
import type { RetrievedChunk } from "./types";

function chunk(i: number): RetrievedChunk {
  return {
    docId: `doc-${i}`,
    docName: `Doc ${i}`,
    chunkIndex: i,
    text: `chunk ${i} content`,
    score: 1 / (i + 1),
  };
}

beforeEach(() => {
  __test.clearCache();
  mocks.chatComplete.mockClear();
  process.env.OPENAI_API_KEY = "sk-property";
});

describe("rerank skip property（候选 ≤ topK 不烧 LLM）", () => {
  it("∀ n ≤ k：零 LLM 调用，且返回与输入完全同序同身份", async () => {
    await fc.assert(
      fc.asyncProperty(
        // 先选 k，再在 [1, k] 内选 n，保证 n ≤ k（避免 fc.pre 丢弃样本）
        fc.integer({ min: 2, max: 10 }).chain((k) =>
          fc.integer({ min: 1, max: k }).map((n) => ({ n, k }))
        ),
        async ({ n, k }) => {
          __test.clearCache();
          mocks.chatComplete.mockClear();
          const chunks = Array.from({ length: n }, (_, i) => chunk(i));

          const out = await rerank("q", chunks, k);

          expect(mocks.chatComplete).not.toHaveBeenCalled();
          expect(out).toEqual(chunks);
        }
      ),
      { numRuns: 40 }
    );
  });

  it("∀ n > k：必须发起一次 rerank 且结果长度被 topK 约束", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 8 }).chain((k) =>
          fc.integer({ min: k + 1, max: 12 }).map((n) => ({ n, k }))
        ),
        async ({ n, k }) => {
          __test.clearCache();
          mocks.chatComplete.mockClear();
          const chunks = Array.from({ length: n }, (_, i) => chunk(i));

          const out = await rerank("q", chunks, k);

          expect(mocks.chatComplete).toHaveBeenCalledTimes(1);
          expect(out).toHaveLength(k);
          // 结果必须是输入候选的子集（不得凭空造 chunk）
          for (const c of out) {
            expect(chunks).toContainEqual(c);
          }
        }
      ),
      { numRuns: 40 }
    );
  });
});
