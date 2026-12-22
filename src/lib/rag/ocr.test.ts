// Unit tests: rag/ocr (pure scan heuristic + env-gated fallback).
// OCR recognition itself is environment-gated (tesseract packs) and stays
// covered by the acceptance smoke script test-parser.
import { afterEach, describe, expect, it, vi } from "vitest";
import { isScannedPdf, ocrImage, ocrScannedPdf, __test } from "./ocr";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isScannedPdf", () => {
  it("treats empty/whitespace and low chars-per-page text as scanned", () => {
    expect(isScannedPdf("", 5)).toBe(true);
    expect(isScannedPdf("   \n  ", 3)).toBe(true);
    expect(isScannedPdf("a".repeat(30), 5)).toBe(true);
    expect(isScannedPdf("short", undefined)).toBe(true);
  });

  it("treats dense text as digital", () => {
    expect(isScannedPdf("a".repeat(200), 5)).toBe(false);
    expect(isScannedPdf("a".repeat(5000), 1)).toBe(false);
    expect(isScannedPdf("a".repeat(60), undefined)).toBe(false);
  });

  it("handles missing page info and nullish text safely", () => {
    expect(isScannedPdf(undefined as unknown as string, 3)).toBe(true);
    expect(isScannedPdf(null as unknown as string)).toBe(true);
  });
});

describe("OCR env config", () => {
  it("reads OCR_ENABLED / OCR_LANG / OCR_MAX_PAGES with defaults and guards", () => {
    vi.stubEnv("OCR_ENABLED", "");
    vi.stubEnv("OCR_LANG", "");
    vi.stubEnv("OCR_MAX_PAGES", "");
    expect(__test.ocrEnabled()).toBe(true);
    expect(__test.ocrLang()).toBe("eng+chi_sim");
    expect(__test.ocrMaxPages()).toBe(20);

    vi.stubEnv("OCR_ENABLED", "false");
    vi.stubEnv("OCR_LANG", "eng");
    vi.stubEnv("OCR_MAX_PAGES", "5");
    expect(__test.ocrEnabled()).toBe(false);
    expect(__test.ocrLang()).toBe("eng");
    expect(__test.ocrMaxPages()).toBe(5);

    vi.stubEnv("OCR_MAX_PAGES", "abc");
    expect(__test.ocrMaxPages()).toBe(20);
  });
});

describe("OCR disabled fallback", () => {
  it("returns null without touching tesseract or pdfjs", async () => {
    vi.stubEnv("OCR_ENABLED", "false");
    await expect(ocrImage(Buffer.from("x"))).resolves.toBeNull();
    await expect(ocrScannedPdf(Buffer.from("%PDF-fake"))).resolves.toBeNull();
  });
});
