// Unit tests: llm/embeddings (pure deterministic hashed embeddings).
import { describe, it, expect } from "vitest";
import { embed, cosine, DIM } from "./embeddings";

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

  it("computes dot product over actual length for 1536 / 3072 / 2048 dims", () => {
    for (const dim of [1536, 2048, 3072]) {
      const a = new Float32Array(dim);
      const b = new Float32Array(dim);
      a[dim - 1] = 1;
      b[dim - 1] = 1;
      // 若循环仍写死 DIM=2048，3072 维最后一位根本不会参与计算。
      expect(cosine(a, b)).toBeCloseTo(1, 6);

      const c = new Float32Array(dim);
      c[dim - 1] = -1;
      expect(cosine(a, c)).toBeCloseTo(-1, 6);
    }
  });

  it("returns 0 safely on dimension mismatch or zero-length vectors (never NaN)", () => {
    const a1536 = new Float32Array(1536).fill(1);
    const b2048 = new Float32Array(2048).fill(1);
    expect(cosine(a1536, b2048)).toBe(0);
    expect(cosine(b2048, a1536)).toBe(0);
    expect(Number.isNaN(cosine(a1536, b2048))).toBe(false);

    expect(cosine(new Float32Array(0), new Float32Array(0))).toBe(0);
    expect(cosine(new Float32Array(0), a1536)).toBe(0);
    expect(cosine(a1536, new Float32Array(0))).toBe(0);
  });
});
