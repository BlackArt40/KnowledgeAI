// Unit tests: rag/ocr (scan heuristic, env config, OCR control flow with mocks).
// Real tesseract/PDF rendering is environment-gated (tesseract packs) and
// remains covered by the acceptance smoke script test-parser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  createWorker: vi.fn(),
  getDocument: vi.fn(),
  createCanvas: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("node:fs", () => ({ default: { existsSync: mocks.existsSync } }));
vi.mock("@/lib/observability/log", () => ({
  log: { warn: mocks.logWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("tesseract.js", () => ({ createWorker: mocks.createWorker }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({ getDocument: mocks.getDocument }));
vi.mock("@napi-rs/canvas", () => ({ createCanvas: mocks.createCanvas }));

import { isScannedPdf, ocrImage, ocrScannedPdf, __test } from "./ocr";

function mockWorker(text: string) {
  const recognize = vi.fn(async () => ({ data: { text } }));
  const terminate = vi.fn(async () => {});
  mocks.createWorker.mockResolvedValue({ recognize, terminate });
  return { recognize, terminate };
}

function mockCanvas() {
  mocks.createCanvas.mockReturnValue({
    getContext: vi.fn(() => ({})),
    toBuffer: vi.fn(() => Buffer.from("png-bytes")),
  });
}

function mockPdf(pages: unknown[]) {
  const doc = {
    numPages: pages.length,
    getPage: vi.fn(async (n: number) => pages[n - 1]),
    destroy: vi.fn(async () => {}),
  };
  mocks.getDocument.mockReturnValue({ promise: Promise.resolve(doc) });
  return doc;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.existsSync.mockReturnValue(true);
  vi.stubEnv("OCR_ENABLED", "true");
  vi.stubEnv("OCR_LANG", "eng");
  vi.stubEnv("OCR_MAX_PAGES", "");
});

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
    expect(mocks.existsSync).not.toHaveBeenCalled();
    expect(mocks.createWorker).not.toHaveBeenCalled();
    expect(mocks.getDocument).not.toHaveBeenCalled();
  });
});

describe("ocrImage", () => {
  it("returns null before creating a worker when a language pack is missing", async () => {
    vi.stubEnv("OCR_LANG", "eng+chi_sim");
    mocks.existsSync.mockImplementation((p: string) => !p.includes("chi_sim"));
    await expect(ocrImage(Buffer.from("img"))).resolves.toBeNull();
    expect(mocks.existsSync).toHaveBeenCalledWith(".tessdata/eng.traineddata");
    expect(mocks.existsSync).toHaveBeenCalledWith(".tessdata/chi_sim.traineddata");
    expect(mocks.createWorker).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalled();
  });

  it("recognizes text, trims it, and terminates the worker", async () => {
    const { terminate } = mockWorker("  recognized text  ");
    await expect(ocrImage(Buffer.from("img"))).resolves.toBe("recognized text");
    expect(mocks.createWorker).toHaveBeenCalledWith("eng", 1, { langPath: ".tessdata", gzip: false });
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("returns null for empty recognition output and still terminates", async () => {
    const { terminate } = mockWorker("   \n ");
    await expect(ocrImage(Buffer.from("img"))).resolves.toBeNull();
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("returns null and logs when worker creation fails", async () => {
    mocks.createWorker.mockRejectedValue(new Error("worker boom"));
    await expect(ocrImage(Buffer.from("img"))).resolves.toBeNull();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ err: "worker boom" }),
      "[ocr] tesseract.js unavailable or recognition failed"
    );
  });

  it("terminates the worker when recognition throws", async () => {
    const terminate = vi.fn(async () => {});
    mocks.createWorker.mockResolvedValue({
      recognize: vi.fn(async () => {
        throw new Error("recognize boom");
      }),
      terminate,
    });
    await expect(ocrImage(Buffer.from("img"))).resolves.toBeNull();
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});

describe("ocrScannedPdf", () => {
  it("uses a direct text layer and only OCRs pages without enough text", async () => {
    mockWorker("Scanned page text");
    mockCanvas();
    const page1 = {
      getTextContent: vi.fn(async () => ({ items: [{ str: "Existing text layer content" }] })),
      getViewport: vi.fn(() => ({ width: 200, height: 100 })),
      render: vi.fn(() => ({ promise: Promise.resolve() })),
      cleanup: vi.fn(),
    };
    const page2 = {
      getTextContent: vi.fn(async () => ({ items: [] })),
      getViewport: vi.fn(() => ({ width: 200, height: 100 })),
      render: vi.fn(() => ({ promise: Promise.resolve() })),
      cleanup: vi.fn(),
    };
    const doc = mockPdf([page1, page2]);

    await expect(ocrScannedPdf(Buffer.from("%PDF-fake"))).resolves.toBe(
      "Existing text layer content\n\nScanned page text"
    );
    expect(page1.render).not.toHaveBeenCalled();
    expect(page2.render).toHaveBeenCalledTimes(1);
    expect(page1.cleanup).toHaveBeenCalled();
    expect(page2.cleanup).toHaveBeenCalled();
    expect(doc.destroy).toHaveBeenCalledTimes(1);
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
  });

  it("falls back to OCR when getTextContent fails", async () => {
    mockWorker("OCR fallback text");
    mockCanvas();
    const page = {
      getTextContent: vi.fn(async () => {
        throw new Error("no text layer");
      }),
      getViewport: vi.fn(() => ({ width: 200, height: 100 })),
      render: vi.fn(() => ({ promise: Promise.resolve() })),
      cleanup: vi.fn(),
    };
    mockPdf([page]);

    await expect(ocrScannedPdf(Buffer.from("%PDF-fake"))).resolves.toBe("OCR fallback text");
    expect(page.render).toHaveBeenCalledTimes(1);
    expect(page.cleanup).toHaveBeenCalled();
  });

  it("caps OCR pages and warns when the PDF has more pages", async () => {
    const page1 = {
      getTextContent: vi.fn(async () => ({ items: [{ str: "Direct page text long enough" }] })),
      getViewport: vi.fn(() => ({ width: 200, height: 100 })),
      render: vi.fn(() => ({ promise: Promise.resolve() })),
      cleanup: vi.fn(),
    };
    const doc = mockPdf([page1, {}]);

    await expect(ocrScannedPdf(Buffer.from("%PDF-fake"), { maxPages: 1 })).resolves.toBe(
      "Direct page text long enough"
    );
    expect(doc.getPage).toHaveBeenCalledTimes(1);
    expect(mocks.logWarn).toHaveBeenCalledWith("[ocr] PDF has 2 pages, OCR'd first 1 (OCR_MAX_PAGES)");
  });

  it("skips failed pages and returns null when nothing is extracted", async () => {
    const page = {
      getTextContent: vi.fn(async () => {
        throw new Error("no text layer");
      }),
      getViewport: vi.fn(() => ({ width: 200, height: 100 })),
      render: vi.fn(() => ({ promise: Promise.reject(new Error("render boom")) })),
      cleanup: vi.fn(),
    };
    const doc = mockPdf([page]);

    await expect(ocrScannedPdf(Buffer.from("%PDF-fake"))).resolves.toBeNull();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ err: "render boom" }),
      "[ocr] page 1 extraction failed, skipping"
    );
    expect(doc.destroy).toHaveBeenCalledTimes(1);
    expect(page.cleanup).not.toHaveBeenCalled();
  });

  it("returns null and logs when the PDF pipeline fails", async () => {
    mocks.getDocument.mockReturnValue({ promise: Promise.reject(new Error("bad pdf")) });
    await expect(ocrScannedPdf(Buffer.from("%PDF-fake"))).resolves.toBeNull();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ err: "bad pdf" }),
      "[ocr] scanned PDF OCR pipeline failed"
    );
  });
});
