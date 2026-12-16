// P6-3 unit tests: rag/vector-index (public API over the memory backend).
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { indexChunks, clearDoc, clearKb, search, chunkCount, getKbEmbeddingSpace } from "./vector-index";
import { embed, EmbeddingDimensionMismatchError } from "@/lib/llm/embeddings";

const env = process.env;
const KB = "vs-test-kb";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_VS__;
  delete (globalThis as Record<string, unknown>).__KAI_BM25__;
  // 空间记录：保键存在（用例直接读写），但清空内容
  globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
  vi.unstubAllEnvs();
});

afterEach(() => {
  process.env = { ...env };
  vi.unstubAllEnvs();
});

describe("vector-index public API", () => {
  it("indexChunks -> search finds the nearest chunks", async () => {
    await indexChunks(KB, "doc-a", "Doc A", ["向量数据库检索技术详解", "另一个完全不相关的句子"]);
    const hits = await search(KB, embed("向量检索"), 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].docId).toBe("doc-a");
    expect(await chunkCount(KB)).toBe(2);
  });

  it("clearDoc removes one doc from the vector store", async () => {
    await indexChunks(KB, "doc-a", "Doc A", ["苹果香蕉水果"]);
    await indexChunks(KB, "doc-b", "Doc B", ["樱桃甜点食谱"]);
    expect(await chunkCount(KB)).toBe(2);
    await clearDoc(KB, "doc-a");
    expect(await chunkCount(KB)).toBe(1);
    const hits = await search(KB, embed("苹果"), 5);
    expect(hits.every((h) => h.docId === "doc-b")).toBe(true);
  });

  it("clearKb removes everything", async () => {
    await indexChunks(KB, "doc-a", "Doc A", ["苹果香蕉水果"]);
    await clearKb(KB);
    expect(await chunkCount(KB)).toBe(0);
    expect(await search(KB, embed("苹果"), 5)).toEqual([]);
  });

  it("falls back to local embeddings when no LLM is configured", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    await indexChunks(KB, "doc-a", "Doc A", ["本地嵌入回退测试内容"]);
    expect(await chunkCount(KB)).toBe(1);
  });

  it("search 在查询维度与索引维度不一致时明确失败（不再返回 NaN 排序）", async () => {
    await indexChunks(KB, "doc-a", "Doc A", ["维度校验测试内容"]);
    // 模拟：索引来自本地哈希（2048），查询来自真实 embedding（1536）
    await expect(search(KB, new Float32Array(1536), 5)).rejects.toThrow(
      EmbeddingDimensionMismatchError
    );
  });

  describe("embedding space guard", () => {
    it("records the space on the first successful index", async () => {
      await indexChunks(KB, "doc-a", "Doc A", ["第一条切片"]);
      const space = getKbEmbeddingSpace(KB);
      expect(space?.dim).toBe(embed("任意文本").length);
      expect(space?.model).toBeTypeOf("string");
    });

    it("skips the vector write when the dimension changes (no cross-space pollution)", async () => {
      // 模拟：索引建立于另一个向量空间（例如 LLM 正常时 1536 维）
      globalThis.__KAI_KB_EMBED_SPACE__!.set(KB, { dim: 1536, model: "text-embedding-3-small", at: Date.now() });

      const res = await indexChunks(KB, "doc-b", "Doc B", ["降级后的切片"]);

      expect(res).toEqual({ indexed: false, dim: embed("x").length, skipped: "space-mismatch" });
      expect(await chunkCount(KB)).toBe(0); // 未写入，已有索引不被污染
      expect(getKbEmbeddingSpace(KB)?.dim).toBe(1536); // 记录保持原空间
    });

    it("clearKb resets the space so a new embedding model can rebuild", async () => {
      globalThis.__KAI_KB_EMBED_SPACE__!.set(KB, { dim: 1536, model: "old-model", at: Date.now() });
      await clearKb(KB);
      expect(getKbEmbeddingSpace(KB)).toBeUndefined();

      const res = await indexChunks(KB, "doc-c", "Doc C", ["重建后的切片"]);
      expect(res.indexed).toBe(true);
      expect(await chunkCount(KB)).toBe(1);
    });
  });
});
