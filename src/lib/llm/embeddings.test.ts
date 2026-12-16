// P6-3 unit tests: llm/embeddings (pure deterministic hashed embeddings).
import { describe, it, expect } from "vitest";
import { embed, cosine, DIM, EmbeddingDimensionMismatchError } from "./embeddings";

describe("embeddings", () => {
  it("produces DIM-dimensional unit vectors", () => {
    const v = embed("hello world");
    expect(v.length).toBe(DIM);
    let sum = 0;
    for (let i = 0; i < DIM; i++) sum += v[i] * v[i];
    expect(Math.sqrt(sum)).toBeCloseTo(1, 5);
  });

  it("is deterministic", () => {
    expect(Array.from(embed("知识管理"))).toEqual(Array.from(embed("知识管理")));
  });

  it("similar text scores higher than dissimilar text", () => {
    const a = embed("向量数据库检索技术");
    const b = embed("向量数据库检索技术研究");
    const c = embed("今天天气很好适合出去散步");
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
  });

  it("CJK bigrams give partial overlap for shared chars", () => {
    const a = embed("知识库");
    const b = embed("知识图谱");
    const c = embed("completely different english");
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
  });

  it("empty text yields zero vector (no crash, cosine 0)", () => {
    const v = embed("");
    let norm = 0;
    for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
    // empty -> no tokens -> all zeros -> len 0 -> normalized to 0/1 = 0
    expect(norm).toBe(0);
  });

  it("identical vectors have cosine 1", () => {
    const a = embed("same phrase here");
    expect(cosine(a, a)).toBeCloseTo(1, 5);
  });

  // 回归：cosine 曾按固定 DIM=2048 循环，当索引是本地哈希（2048）而查询来自
  // 真实 embedding（1536/1024）时越界读取得到 undefined，相似度恒为 NaN，
  // 排序退化为插入顺序且没有任何报错。
  it("throws on dimension mismatch instead of returning NaN", () => {
    const local = embed("本地哈希 2048 维");
    const apiLike = new Float32Array(1536).fill(0.1);

    expect(() => cosine(apiLike, local)).toThrow(EmbeddingDimensionMismatchError);
    try {
      cosine(apiLike, local);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EmbeddingDimensionMismatchError);
      expect((err as EmbeddingDimensionMismatchError).dimA).toBe(1536);
      expect((err as EmbeddingDimensionMismatchError).dimB).toBe(DIM);
      expect((err as Error).message).toContain("1536");
      expect((err as Error).message).toContain(String(DIM));
    }
  });
});
