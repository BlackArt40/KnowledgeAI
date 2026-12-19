// Batch 2 (P1): storage abstraction in local mode (S3 path needs a live
// endpoint and is covered by the smoke `infra` group). Focus: the whitelist,
// the deterministic document key, and the path-containment check that keeps a
// crafted key from escaping .uploads.
import { promises as fs } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteDocFile,
  deleteKbUploads,
  docStorageKey,
  isStorageEnabled,
  readFile,
  saveDocFile,
  validateFile,
} from "./index";

beforeEach(() => {
  delete process.env.S3_ENDPOINT;
  delete process.env.S3_ACCESS_KEY;
  delete process.env.S3_SECRET_KEY;
});

describe("validateFile", () => {
  it.each([".md", ".PDF", ".docx", ".xlsx", ".srt", ".png", ".csv", ".markdown"])(
    "accepts the whitelisted extension %s",
    (ext) => {
      expect(validateFile(`file${ext}`, 1024)).toEqual({ ok: true });
    }
  );

  it.each([".exe", ".sh", ".zip", "", ".md.exe"])("rejects %s and lists the allowed set", (ext) => {
    const res = validateFile(`file${ext}`, 1024);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("不支持的文件类型");
  });

  it("rejects files above the 50 MB default with a readable message", () => {
    const res = validateFile("big.md", 51 * 1024 * 1024);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("文件过大");
    expect(res.error).toContain("51.0MB");
  });

  it("accepts a file exactly at the limit", () => {
    expect(validateFile("edge.md", 50 * 1024 * 1024)).toEqual({ ok: true });
  });
});

describe("docStorageKey", () => {
  it("derives a deterministic, sanitised key", () => {
    expect(docStorageKey("kb_1", "doc_1", "季度 报告?.pdf")).toBe("kb_1/doc_1-季度_报告_.pdf");
  });

  it("keeps Chinese characters and dots/dashes", () => {
    expect(docStorageKey("kb_1", "doc_1", "报告-v1.2.md")).toBe("kb_1/doc_1-报告-v1.2.md");
  });

  it("replaces every slash so the key cannot nest directories", () => {
    expect(docStorageKey("kb_1", "doc_1", "../../etc/passwd")).toBe("kb_1/doc_1-.._.._etc_passwd");
  });
});

describe("local mode", () => {
  it("reports storage disabled without S3 credentials", () => {
    expect(isStorageEnabled()).toBe(false);
  });

  it("refuses keys that escape the uploads root", async () => {
    await expect(readFile("../package.json")).rejects.toThrow(/非法文件 key/);
    await expect(readFile("/etc/passwd")).rejects.toThrow(/非法文件 key/);
  });

  it("writes document files under .uploads/<kb>/ and deletes them silently", async () => {
    const backend = await saveDocFile("kb_storage", "doc_1", "a.md", Buffer.from("body"));
    expect(backend).toBe("local");

    // Deleting twice must not throw (cleanup paths run on already-gone files).
    await expect(deleteDocFile("kb_storage", "doc_1", "a.md")).resolves.toBeUndefined();
    await expect(deleteDocFile("kb_storage", "doc_1", "a.md")).resolves.toBeUndefined();
  });

  it("deleteKbUploads removes the KB upload dir and refuses paths outside .uploads", async () => {
    await saveDocFile("kb_delete_me", "doc_1", "a.md", Buffer.from("body"));
    await expect(readFile("kb_delete_me/doc_1-a.md")).resolves.toEqual(Buffer.from("body"));

    await expect(deleteKbUploads("kb_delete_me")).resolves.toBeUndefined();
    await expect(readFile("kb_delete_me/doc_1-a.md")).rejects.toThrow();

    // Containment guard: escaping / missing ids are no-ops, not deletes outside root.
    await expect(deleteKbUploads("../escape")).resolves.toBeUndefined();
    await expect(deleteKbUploads("kb_missing")).resolves.toBeUndefined();
  });

  it("deleteKbUploads swallows filesystem cleanup failures", async () => {
    const spy = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("EACCES"));
    try {
      await expect(deleteKbUploads("kb_cleanup_fail")).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
