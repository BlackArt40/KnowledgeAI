// C1 回归（2026-12-11 不变量审计）：冷启动后 hydrate 只恢复文档行，检索索引
// （__KAI_BM25__ / __KAI_VS__）原本静默归零——rebuildDocIndex 必须按正文重建
// BM25（恒定），向量仅在 memory 后端 + 本地 embedding（免费）时重建。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  embeddingModel: vi.fn(async () => "local"),
}));

vi.mock("@/lib/llm/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm/provider")>();
  return { ...actual, embeddingModel: mocks.embeddingModel };
});

import { rebuildDocIndex } from "./indexer";
import { searchBM25, clearBM25Kb } from "./bm25";
import { search, clearKb, getKbEmbeddingSpace } from "./vector-index";
import { embed } from "@/lib/llm/embeddings";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

const SETTINGS: KbSettings = { chunkSize: 256, chunkOverlap: 32, embeddingModel: "local", topK: 5 };

function doc(id: string, content: string): KbDocument {
  return {
    id, kbId: "kb-rebuild", name: `${id}.md`, type: "markdown", size: content.length,
    status: "ready", progress: 100, chunks: 0, content, uploadedAt: Date.now(),
  };
}

beforeEach(() => {
  // 与冷启动等价：清空全部 RAG globalThis 状态（vitest.setup 已保证无 API key）
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.__KAI_BM25__;
  delete g.__KAI_BM25_DOCS__;
  delete g.__KAI_VS__;
  delete g.__KAI_KB_EMBED_SPACE__;
  delete g.__KAI_PARENT_MAP__;
  mocks.embeddingModel.mockResolvedValue("local");
});

afterEach(() => {
  clearKb("kb-rebuild");
  clearBM25Kb("kb-rebuild");
});

describe("rebuildDocIndex（C1：冷启动索引重建）", () => {
  it("本地 embedding：BM25 与向量索引都被重建且空间记录恢复", async () => {
    const r = await rebuildDocIndex(doc("d1", "量子计算的纠错码原理与表面码"), SETTINGS);
    expect(r.chunks).toBeGreaterThan(0);
    expect(r.vectorIndexed).toBe(true);
    expect(searchBM25("kb-rebuild", "量子 纠错", 5).length).toBeGreaterThan(0);
    const hits = await search("kb-rebuild", embed("量子纠错"), 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(getKbEmbeddingSpace("kb-rebuild")).toMatchObject({ dim: 2048 });
  });

  it("API embedding 配置下：只重建 BM25，不烧预算重建向量", async () => {
    mocks.embeddingModel.mockResolvedValue("text-embedding-3-small");
    const r = await rebuildDocIndex(doc("d2", "机器学习中的梯度下降优化方法"), SETTINGS);
    expect(r.chunks).toBeGreaterThan(0);
    expect(r.vectorIndexed).toBe(false);
    expect(searchBM25("kb-rebuild", "梯度 下降", 5).length).toBeGreaterThan(0);
    expect(await search("kb-rebuild", embed("梯度下降"), 5)).toHaveLength(0);
    expect(getKbEmbeddingSpace("kb-rebuild")).toBeUndefined();
  });

  it("空正文：no-op", async () => {
    const r = await rebuildDocIndex(doc("d3", "   "), SETTINGS);
    expect(r).toEqual({ chunks: 0, vectorIndexed: false });
    expect(searchBM25("kb-rebuild", "任意", 5)).toHaveLength(0);
  });
});
