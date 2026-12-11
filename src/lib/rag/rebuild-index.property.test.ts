// C1 属性测试（2026-12-11 不变量审计）：冷启动后 rebuildDocIndex 必须恢复检索性。
//
// 不变量：对任意非空正文与正文中出现的任意词条，在 RAG globalThis 状态清空
// （等价于进程重启）后，rebuildDocIndex 重建的 BM25 索引必须让该词条的查询
// 命中原文档；重建幂等；向量/空间仅在本地 embedding 模式恢复。
// 反例历史：hydrate 只恢复文档行不重建索引，重启后 retrieve 静默返回空。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const mocks = vi.hoisted(() => ({
  embeddingModel: vi.fn(async () => "local"),
}));

vi.mock("@/lib/llm/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm/provider")>();
  return { ...actual, embeddingModel: mocks.embeddingModel };
});

import { rebuildDocIndex } from "./indexer";
import { bm25ChunkCount, searchBM25, clearBM25Kb } from "./bm25";
import { search, clearKb, getKbEmbeddingSpace } from "./vector-index";
import { embed } from "@/lib/llm/embeddings";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

const KB = "prop-rebuild";
const WORDS = ["vector", "search", "refund", "invoice", "chunk", "quantum", "纠错", "梯度"];

const SETTINGS: KbSettings = { chunkSize: 256, chunkOverlap: 32, embeddingModel: "local", topK: 5 };

function doc(content: string): KbDocument {
  return {
    id: "doc-prop", kbId: KB, name: "prop.md", type: "markdown", size: content.length,
    status: "ready", progress: 100, chunks: 0, content, uploadedAt: Date.now(),
  };
}

/** 与冷启动完全等价：内存 store 的文档行保留，RAG globalThis 状态全部丢失。 */
function simulateColdStart(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.__KAI_BM25__;
  delete g.__KAI_BM25_DOCS__;
  delete g.__KAI_VS__;
  delete g.__KAI_KB_EMBED_SPACE__;
  delete g.__KAI_PARENT_MAP__;
}

beforeEach(() => {
  simulateColdStart();
  mocks.embeddingModel.mockResolvedValue("local");
});

afterEach(() => {
  clearKb(KB);
  clearBM25Kb(KB);
});

describe("rebuildDocIndex properties（C1）", () => {
  it("对任意正文与其中任意词条：冷启动 → 重建 → BM25 必命中原文档（本地 embedding 时向量/空间一并恢复）", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...WORDS),
        fc.array(fc.constantFrom(...WORDS), { minLength: 0, maxLength: 8 }),
        async (queryWord, rest) => {
          const content = [queryWord, ...rest].join(" ");
          simulateColdStart(); // 重启后索引为空——反例的原始形态
          expect(searchBM25(KB, queryWord, 5)).toHaveLength(0);

          const r = await rebuildDocIndex(doc(content), SETTINGS);
          expect(r.chunks).toBeGreaterThan(0);
          expect(r.vectorIndexed).toBe(true);

          const hits = searchBM25(KB, queryWord, 5);
          expect(hits.length).toBeGreaterThan(0);
          expect(hits[0]).toMatchObject({ docId: "doc-prop" });
          expect(hits[0].score).toBeGreaterThan(0);
          // 本地 embedding 免费，向量与空间记录必须一并恢复
          expect((await search(KB, embed(queryWord), 5)).length).toBeGreaterThan(0);
          expect(getKbEmbeddingSpace(KB)).toMatchObject({ dim: 2048 });
        }
      ),
      { numRuns: 50 }
    );
  });

  it("API embedding 模式：对任意模型名，重建后 BM25 恒可检索且不触碰向量", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 3, maxLength: 12 }).filter((s) => /^[a-z0-9-]+$/.test(s)),
        fc.constantFrom(...WORDS),
        async (apiModel, queryWord) => {
          mocks.embeddingModel.mockResolvedValue(apiModel);
          const content = `${queryWord} appears in this chunk`;
          simulateColdStart();

          const r = await rebuildDocIndex(doc(content), SETTINGS);
          expect(r.vectorIndexed).toBe(false); // 成本边界：不烧 API 预算
          expect(getKbEmbeddingSpace(KB)).toBeUndefined();
          expect(searchBM25(KB, queryWord, 5).length).toBeGreaterThan(0); // BM25 恒恢复
        }
      ),
      { numRuns: 30 }
    );
  });

  it("重建幂等：任意正文重建两次，切片数与索引规模一致", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 10 }),
        async (words) => {
          const d = doc(words.join(" "));
          clearBM25Kb(KB);
          const first = await rebuildDocIndex(d, SETTINGS);
          const second = await rebuildDocIndex(d, SETTINGS);
          expect(second.chunks).toBe(first.chunks);
          expect(bm25ChunkCount(KB)).toBe(first.chunks);
        }
      ),
      { numRuns: 50 }
    );
  });
});
