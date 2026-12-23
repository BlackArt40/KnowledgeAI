// Unit tests: kb/meta doc-type mapping.
import { describe, expect, it } from "vitest";
import { docTypeFromName, isTextLike } from "./meta";

describe("docTypeFromName", () => {
  it("maps image extensions case-insensitively", () => {
    for (const name of ["photo.png", "photo.JPG", "scan.jpeg", "anim.gif", "img.webp", "pic.bmp"]) {
      expect(docTypeFromName(name)).toBe("image");
    }
  });

  it("maps the other supported doc types and falls back to other", () => {
    expect(docTypeFromName("paper.pdf")).toBe("pdf");
    expect(docTypeFromName("spec.doc")).toBe("word");
    expect(docTypeFromName("spec.docx")).toBe("word");
    expect(docTypeFromName("readme.md")).toBe("markdown");
    expect(docTypeFromName("https://example.com/a")).toBe("web");
    expect(docTypeFromName("data.csv")).toBe("csv");
    expect(docTypeFromName("notes.txt")).toBe("text");
    expect(docTypeFromName("movie.srt")).toBe("subtitle");
    expect(docTypeFromName("talk.vtt")).toBe("subtitle");
    expect(docTypeFromName("archive.bin")).toBe("other");
  });
});

describe("isTextLike", () => {
  it("treats markdown/text/csv/subtitle as text-like", () => {
    for (const t of ["markdown", "text", "csv", "subtitle"] as const) {
      expect(isTextLike(t)).toBe(true);
    }
    expect(isTextLike("image")).toBe(false);
    expect(isTextLike("pdf")).toBe(false);
  });
});
