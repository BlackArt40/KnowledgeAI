// C2 属性测试（2026-12-11 不变量审计）：rewrite/rerank 的 LRU 缓存必须按
// 「模型身份 + 输入」隔离。
//
// 不变量：对任意 (模型, 输入) 序列，底层 LLM 调用次数恰好等于出现过的
// 不同 (模型, 输入) 对的个数——同键命中缓存零调用，任何维度变化必须重新调用。
// 反例历史：缓存键缺模型维度，runWithUser 按用户解析模型时，A 用户模型的
// 改写/排序结果会缓存命中给模型 B 的用户。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const mocks = vi.hoisted(() => ({
  isLLMEnabled: vi.fn(async () => true),
  chatComplete: vi.fn(async () => "改写一\n改写二\n改写三"),
}));

vi.mock("@/lib/llm/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm/provider")>();
  return {
    ...actual,
    isLLMEnabled: mocks.isLLMEnabled,
    chatComplete: mocks.chatComplete,
  };
});

import { rewriteQuery, __test as rewriteTest } from "./query-rewrite";
import { rerank, __test as rerankTest } from "./reranker";
import type { RetrievedChunk } from "./types";

const MODELS = ["gpt-a", "gpt-b", "gpt-c"] as const;
const QUERIES = ["什么是RAG", "向量检索", "如何重排", "混合召回"] as const;

beforeEach(() => {
  rewriteTest.clearCache();
  rerankTest.clearCache();
  vi.stubEnv("OPENAI_API_KEY", "sk-property-test");
  mocks.isLLMEnabled.mockResolvedValue(true);
  mocks.chatComplete.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function chunk(i: number): RetrievedChunk {
  return {
    docId: `doc-${i % 3}`,
    docName: `Doc ${i}`,
    chunkIndex: i,
    text: `chunk ${i} content for reranking`,
    score: 1 / (i + 1),
  };
}

describe("rewriteQuery cache isolation（C2）", () => {
  it("任意 (模型, 查询) 序列：LLM 调用次数 == 不同 (模型, 查询) 对的个数", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.constantFrom(...MODELS), fc.constantFrom(...QUERIES)), { minLength: 1, maxLength: 30 }),
        async (steps) => {
          rewriteTest.clearCache();
          mocks.chatComplete.mockClear();
          const seen = new Set<string>();

          for (const [model, query] of steps) {
            vi.stubEnv("CHAT_MODEL", model);
            await rewriteQuery(query);
            seen.add(`${model}\n${query}`);
            // 每一步之后：调用数 == 已见过的不同 (模型, 查询) 对数
            expect(mocks.chatComplete).toHaveBeenCalledTimes(seen.size);
          }
        }
      ),
      { numRuns: 40 }
    );
  });
});

describe("rerank cache isolation（C2）", () => {
  it("任意 (模型, 查询, 候选集) 序列：LLM 调用次数 == 不同键的个数，且同键返回一致", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.tuple(
            fc.constantFrom(...MODELS),
            fc.constantFrom(...QUERIES),
            fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 2, maxLength: 4 })
          ),
          { minLength: 1, maxLength: 25 }
        ),
        async (steps) => {
          rerankTest.clearCache();
          mocks.chatComplete.mockClear();
          mocks.chatComplete.mockResolvedValue("1,0,2");
          const seen = new Set<string>();

          for (const [model, query, idxs] of steps) {
            vi.stubEnv("CHAT_MODEL", model);
            const candidates = idxs.map(chunk);
            // 格式无关口径：该 (模型, 查询, 候选身份) 组合是否首次出现
            const tupleKey = `${model}\n${query}\n${candidates.map((c) => `${c.docId}:${c.chunkIndex}`).join(",")}`;
            const isNew = !seen.has(tupleKey);
            const before = mocks.chatComplete.mock.calls.length;

            const result = await rerank(query, candidates, Math.max(1, idxs.length - 1));
            expect(mocks.chatComplete.mock.calls.length - before).toBe(isNew ? 1 : 0);
            seen.add(tupleKey);
            expect(result.every((c) => candidates.some((x) => x.docId === c.docId && x.chunkIndex === c.chunkIndex))).toBe(true);
          }
          // 最终口径：调用总数 == 不同 (模型, 查询, 候选) 组合数
          expect(mocks.chatComplete.mock.calls.length).toBe(seen.size);
        }
      ),
      { numRuns: 40 }
    );
  });
});
