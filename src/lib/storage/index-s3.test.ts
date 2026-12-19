// P1-1: S3-mode delete fallback — deleteDocFile swallows backend failures so
// cleanup paths stay idempotent even when the object is already gone.
import { describe, expect, it, vi } from "vitest";

vi.mock("./s3", () => ({
  getS3Config: () => ({
    endpoint: "https://s3.test",
    bucket: "bucket",
    accessKey: "key",
    secretKey: "secret",
    region: "us-east-1",
    publicUrl: "https://s3.test/bucket",
    forcePathStyle: true,
  }),
  deleteFromS3: vi.fn().mockRejectedValue(new Error("NoSuchKey")),
  uploadToS3: vi.fn(),
  downloadFromS3: vi.fn(),
}));

import { deleteDocFile, deleteKbUploads, isStorageEnabled } from "./index";

describe("storage in S3 mode", () => {
  it("enables storage when the config is present", () => {
    expect(isStorageEnabled()).toBe(true);
  });

  it("deleteDocFile swallows S3 delete failures", async () => {
    await expect(deleteDocFile("kb_1", "doc_1", "a.md")).resolves.toBeUndefined();
  });

  it("deleteKbUploads is a no-op in S3 mode", async () => {
    await expect(deleteKbUploads("kb_1")).resolves.toBeUndefined();
  });
});
