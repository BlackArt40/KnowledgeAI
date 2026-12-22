// Unit tests: rag/chunker (pure text splitting).
import { describe, it, expect } from "vitest";
import { smartChunk, chunkText, __test } from "./chunker";

const { computeDensity, dynamicChunkSize } = __test;

describe("chunker computeDensity / dynamicChunkSize", () => {
  it("dense code scores higher than sparse narrative", () => {
    const dense = "```python\ndef foo():\n    return 42\n```\n\n```python\ndef bar():\n    return 99\n```";
    const sparse = "This is a short paragraph.\n\nAnother short paragraph here.\n\nAnd a third one too.";
    expect(computeDensity(dense)).toBeGreaterThan(computeDensity(sparse));
    expect(computeDensity(dense)).toBeGreaterThan(0.3);
    expect(computeDensity(sparse)).toBeLessThan(0.3);
  });

  it("dynamicChunkSize shrinks dense, grows sparse, keeps medium", () => {
    expect(dynamicChunkSize(500, 0.8)).toBeLessThan(500);
    expect(dynamicChunkSize(500, 0.1)).toBeGreaterThan(500);
    expect(dynamicChunkSize(500, 0.45)).toBe(500);
  });
});

describe("chunker smartChunk", () => {
  it("returns [] for empty/whitespace input", () => {
    expect(smartChunk("", { chunkSize: 100, chunkOverlap: 10 })).toEqual([]);
    expect(smartChunk("   \n  ", { chunkSize: 100, chunkOverlap: 10 })).toEqual([]);
  });

  it("splits by markdown headings with section paths", () => {
    const md = "# Title\n\n" + "Para one with enough content to fill. ".repeat(5) +
      "\n\n## Subtitle\n\n" + "Para two with enough content to fill. ".repeat(5) +
      "\n\n### Deep\n\n" + "Para three with enough content to fill. ".repeat(5);
    const chunks = smartChunk(md, { chunkSize: 150, chunkOverlap: 10, addSectionPrefix: true, dynamic: false });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.sectionPath.length > 0)).toBe(true);
    expect(chunks.some((c) => c.text.includes("[Title"))).toBe(true);
  });

  it("keeps tables intact in one chunk", () => {
    const md = "# Data\n\n| Col A | Col B |\n|-------|-------|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |";
    const chunks = smartChunk(md, { chunkSize: 50, chunkOverlap: 5, addSectionPrefix: true });
    expect(chunks.some((c) => c.text.includes("| Col A |") && c.text.includes("| 7 | 8 |"))).toBe(true);
  });

  it("keeps code blocks intact", () => {
    const md = "# Code\n\n```python\ndef hello():\n    print('hello world')\n    return True\n```";
    const chunks = smartChunk(md, { chunkSize: 50, chunkOverlap: 5, addSectionPrefix: true });
    expect(chunks.some((c) => c.text.includes("```python") && c.text.includes("return True"))).toBe(true);
  });

  it("falls back to character chunking for plain text", () => {
    const text = "Plain text without any structure. ".repeat(40);
    const chunks = smartChunk(text, { chunkSize: 100, chunkOverlap: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].sectionPath).toEqual([]);
    // every chunk within (chunkSize + slack) length
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(110);
  });

  it("parent-child produces children with parent context", () => {
    const md = "# Sparse Section\n\n" + "Narrative paragraph with a moderate amount of descriptive text. ".repeat(10) +
      "\n\n## Dense Section\n\n```typescript\ninterface Config {\n  apiKey: string;\n  baseUrl: string;\n  model: string;\n  temperature: number;\n}\n```";
    const chunks = smartChunk(md, { chunkSize: 400, chunkOverlap: 50, parentChild: true, addSectionPrefix: true });
    expect(chunks.length).toBeGreaterThan(0);
    const withParent = chunks.filter((c) => c.parentId !== undefined && c.parentText !== undefined);
    expect(withParent.length).toBe(chunks.length);
    for (const c of chunks) expect((c.parentText?.length ?? 0)).toBeGreaterThanOrEqual(c.text.length);
  });

  it("parent-child groups children under multiple parents", () => {
    const md = "# Sparse Section\n\n" + "Narrative paragraph with a moderate amount of descriptive text. ".repeat(20) +
      "\n\n## Dense Section\n\n" + "```typescript\nconst x = 1;\nfunction f() { return x; }\n```\n\n" +
      "| Col A | Col B |\n|-------|-------|\n| 1 | 2 |\n| 3 | 4 |";
    const chunks = smartChunk(md, { chunkSize: 300, chunkOverlap: 20, parentChild: true, addSectionPrefix: true });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.parentId !== undefined && c.parentText !== undefined)).toBe(true);
    const parentIds = new Set(chunks.map((c) => c.parentId));
    expect(parentIds.size).toBeGreaterThan(1);
  });

  it("dynamic chunking yields dense chunks smaller than sparse ones", () => {
    const sparseNarrative = Array.from({ length: 8 }, (_, i) =>
      `This is flowing narrative paragraph ${i + 1} about general concepts in a flowing manner without technical detail. It continues with more context and reasoning about the topic at hand, providing background for the reader.`
    ).join("\n\n");
    const mixedMd = `# Sparse Narrative\n\n${sparseNarrative}\n\n# Dense Technical\n\n\`\`\`typescript\ninterface Config { apiKey: string; baseUrl: string; model: string; temp: number; retries: number; timeout: number; maxTokens: number; }\nconst cfg: Config = { apiKey: "", baseUrl: "http://x", model: "gpt", temp: 0.3, retries: 3, timeout: 30000, maxTokens: 2000 };\nfunction init(c: Config) { return { ...c, initialized: true }; }\nfunction validate(c: Partial<Config>) { return Object.keys(c).length > 0; }\n\`\`\`\n\n| Col A | Col B | Col C | Col D |\n|-------|-------|-------|-------|\n| 1 | 2 | 3 | 4 |\n| 5 | 6 | 7 | 8 |\n| 9 | 10 | 11 | 12 |\n| 13 | 14 | 15 | 16 |\n`;
    const chunks = smartChunk(mixedMd, { chunkSize: 500, chunkOverlap: 20, dynamic: true, addSectionPrefix: true });
    expect(chunks.length).toBeGreaterThan(0);
    const sparseChunks = chunks.filter((c) => c.sectionPath.includes("Sparse Narrative") && !c.text.includes("```") && !c.text.includes("| Col"));
    const denseChunks = chunks.filter((c) => c.sectionPath.includes("Dense Technical") || c.text.includes("```") || c.text.includes("| Col A"));
    expect(sparseChunks.length).toBeGreaterThan(0);
    expect(denseChunks.length).toBeGreaterThan(0);
    const avgSparse = sparseChunks.reduce((s, c) => s + c.text.length, 0) / sparseChunks.length;
    const avgDense = denseChunks.reduce((s, c) => s + c.text.length, 0) / denseChunks.length;
    expect(avgDense).toBeLessThan(avgSparse);
  });
});

describe("chunker chunkText (backward compat)", () => {
  it("returns plain string[]", () => {
    const out = chunkText("Just some plain text content here.", 50, 10);
    expect(Array.isArray(out)).toBe(true);
    expect(typeof out[0]).toBe("string");
  });
});
