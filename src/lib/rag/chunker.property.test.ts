// Batch 2 (property-based): chunking must never lose content, no matter the
// input shape. Example-based tests cover the markdown/table paths; these
// properties cover the long tail of generated plain text.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { chunkText } from "./chunker";

const SEGMENTS = ["客服", "退款", "知识库", "检索", "向量", "BM25", "切片", "引用", "答案", "文档"];

/** Plain narrative text (no headings / tables / code fences). */
const plainText = (min = 1) =>
  fc
    .array(fc.constantFrom(...SEGMENTS), { minLength: min, maxLength: 120 })
    .map((parts) => parts.join(" "));

describe("chunkText properties", () => {
  it("returns [] for empty or whitespace-only input", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[ \t\n\r]*$/), (blank) => {
        expect(chunkText(blank, 200, 20)).toEqual([]);
      })
    );
  });

  it("never emits an empty chunk", () => {
    fc.assert(
      fc.property(plainText(), (text) => {
        for (const chunk of chunkText(text, 200, 20)) {
          expect(chunk.trim().length).toBeGreaterThan(0);
        }
      })
    );
  });

  it("keeps every character of the input somewhere in the output", () => {
    fc.assert(
      fc.property(plainText(), (text) => {
        const chunks = chunkText(text, 120, 10);
        const joined = chunks.join("");
        for (const ch of text.replace(/\s/g, "")) {
          expect(joined).toContain(ch);
        }
      })
    );
  });

  it("loses no line when a chunk boundary snaps back to a newline", () => {
    // 回归：characterChunk 把 end 回退到换行处后，游标仍按 chunkSize-overlap
    // 的固定步长推进，[end, i+step) 整段被跳过。上面「单字符出现过」的断言
    // 会被重复字掩盖，这里用每行唯一编号 + 行宽远小于 chunkSize 的文本，
    // 保证块尾一定落在换行处，任何整段丢失都会让某一行彻底消失。
    fc.assert(
      fc.property(
        fc.integer({ min: 60, max: 240 }), // chunkSize（远大于行宽，结尾必落在换行）
        fc.integer({ min: 0, max: 15 }), // chunkOverlap
        fc.integer({ min: 10, max: 120 }), // 行数
        fc.integer({ min: 1, max: 10 }), // 行内填充宽度
        (size, overlap, count, width) => {
          fc.pre(overlap < size / 2);
          const lines = Array.from(
            { length: count },
            (_, i) => `L${String(i).padStart(4, "0")}${"甲".repeat(width)}`
          );
          const chunks = chunkText(lines.join("\n"), size, overlap);
          const joined = chunks.join("\n");
          for (const line of lines) {
            expect(joined).toContain(line);
          }
        }
      )
    );
  });

  it("bounds chunk length: sparse text grows at most 1.3x, dense shrinks", () => {
    fc.assert(
      fc.property(plainText(), fc.integer({ min: 40, max: 400 }), (text, size) => {
        const chunks = chunkText(text, size, Math.floor(size / 10));
        for (const chunk of chunks) {
          expect(chunk.length).toBeLessThanOrEqual(Math.ceil(size * 1.3) + 1);
        }
      })
    );
  });

  it("is stable: chunking the same text twice yields the same chunks", () => {
    fc.assert(
      fc.property(plainText(), (text) => {
        expect(chunkText(text, 150, 15)).toEqual(chunkText(text, 150, 15));
      })
    );
  });
});
