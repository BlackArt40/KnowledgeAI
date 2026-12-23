// Unit tests: parser/OCR dynamic dependencies resolve in the real runtime.
// Replaces the former `verify-imports` acceptance smoke script.
import { describe, expect, it } from "vitest";

const MODULES = [
  "mammoth",
  "xlsx",
  "tesseract.js",
  "pdfjs-dist/legacy/build/pdf.mjs",
  "@napi-rs/canvas",
];

describe("parser/OCR optional modules resolve", () => {
  it.each(MODULES)("dynamic import resolves %s", async (mod) => {
    await expect(import(mod)).resolves.toBeDefined();
  });
});
