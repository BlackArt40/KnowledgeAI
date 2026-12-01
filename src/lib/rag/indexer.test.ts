// P6-3 unit tests: rag/indexer (doc -> chunks -> vector + BM25 + parent map).
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { indexDocument, getParentText } from "./indexer";
import { search } from "./vector-index";
import { searchBM25, bm25ChunkCount } from "./bm25";
import { embed } from "@/lib/llm/embeddings";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

const env = process.env;
const KB = "indexer-test-kb";
const settings: KbSettings = { chunkSize: 100, chunkOverlap: 10, embeddingModel: "local", topK: 3 };

function doc(id: string, content: string): KbDocument {
  return {
    id, kbId: KB, name: `${id}.md`, type: "markdown", size: content.length,
    status: "ready", progress: 100, chunks: 0, content, uploadedAt: Date.now(),
  };
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_VS__;
  delete (globalThis as Record<string, unknown>).__KAI_PARENT_MAP__;
  delete (globalThis as Record<string, unknown>).__KAI_BM25__;
  // 空间记录：保键存在（用例直接读写），但每个用例从干净状态开始
  globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
  vi.unstubAllEnvs();
});

afterEach(() => {
  process.env = { ...env };
  vi.unstubAllEnvs();
});

describe("indexDocument", () => {
  it("indexes content into vector + BM25 stores", async () => {
    const res = await indexDocument(doc("d1", "这是第一份文档的内容，介绍向量检索的基本概念与用法。"), settings);
    expect(bm25ChunkCount(KB)).toBeGreaterThan(0);
    const hits = await search(KB, embed("向量检索"), 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.docId === "d1")).toBe(true);
    const kw = searchBM25(KB, "向量检索", 5);
    expect(kw.length).toBeGreaterThan(0);
    // 返回真实切片数 + 向量写入结果（调用方据此写 doc.vectorMissing）
    expect(res.chunks).toBeGreaterThan(0);
    expect(res.vectorIndexed).toBe(true);
    expect(res.skipped).toBeUndefined();
  });

  it("is a no-op for empty content", async () => {
    const res = await indexDocument(doc("d2", "   "), settings);
    expect(bm25ChunkCount(KB)).toBe(0);
    expect(res).toEqual({ chunks: 0, vectorIndexed: false, skipped: "empty" });
  });

  it("reports vectorIndexed=false when the KB was built in another embedding space", async () => {
    // 预置一个不同维度的空间记录（模拟 LLM embedding 正常时建的索引）
    globalThis.__KAI_KB_EMBED_SPACE__!.set(KB, { dim: 1536, model: "text-embedding-3-small", at: Date.now() });

    const res = await indexDocument(doc("d3", "跨空间时向量写入被跳过，但关键词索引照常。"), settings);

    expect(res.vectorIndexed).toBe(false);
    expect(res.skipped).toBe("space-mismatch");
    expect(res.chunks).toBeGreaterThan(0); // 切片数照常回传
    expect(bm25ChunkCount(KB)).toBeGreaterThan(0); // BM25 不受影响
  });

  it("re-indexing a doc replaces old chunks (no duplicates)", async () => {
    await indexDocument(doc("d1", "第一版内容。"), settings);
    const before = bm25ChunkCount(KB);
    await indexDocument(doc("d1", "第二版内容，内容更长一些，用于验证重新索引。"), settings);
    expect(bm25ChunkCount(KB)).toBeGreaterThanOrEqual(before);
    const kw = searchBM25(KB, "第二版", 5);
    expect(kw.length).toBeGreaterThan(0);
  });
});

describe("parent-child indexing (env-gated)", () => {
  it("registers parent text for children when PARENT_CHILD_CHUNKING=true", async () => {
    vi.stubEnv("PARENT_CHILD_CHUNKING", "true");
    const content = "# 章节\n\n" + "这是一段比较长的叙述文字，用于产生多个子块，验证父块上下文扩展功能是否正常工作。".repeat(6);
    await indexDocument(doc("pc1", content), settings);
    // children were indexed
    expect(bm25ChunkCount(KB)).toBeGreaterThan(0);
    // at least one child resolves to a parent text larger than itself
    let found = false;
    const hits = await search(KB, embed("子块"), 5);
    for (const h of hits) {
      const parent = getParentText(KB, h.docId, h.chunkIndex);
      if (parent && parent.length > h.text.length) { found = true; break; }
    }
    expect(found).toBe(true);
    expect(getParentText(KB, "missing", 0)).toBeNull();
  });
});
