// 存储读取 wiring：#161 的核心 bug 是 S3 模式上传成功、处理阶段却只读本地
// `.uploads`，导致解析拿不到内容。这里用 mock 锁定「S3 开启时走对象存储」。
import { beforeEach, describe, expect, it, vi } from "vitest";

const { enabled, readFileMock } = vi.hoisted(() => ({
  enabled: vi.fn(() => true),
  readFileMock: vi.fn(),
}));

vi.mock("@/lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage")>();
  return {
    ...actual,
    isStorageEnabled: () => enabled(),
    readFile: (key: string) => readFileMock(key),
  };
});

import { addDocument, createKb, readUploadedFile } from "@/lib/kb/store";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
  enabled.mockReturnValue(true);
  readFileMock.mockReset();
});

describe("readUploadedFile 的存储后端", () => {
  it("S3 模式按 docStorageKey 从对象存储回读", async () => {
    const kb = createKb({ name: "存储", desc: "" }, "usr_owner");
    const doc = addDocument({ kbId: kb.id, name: "报告 v1.pdf", size: 5, skipEnqueue: true });
    readFileMock.mockResolvedValue(Buffer.from("hello"));

    const buf = await readUploadedFile(doc);

    expect(buf?.toString()).toBe("hello");
    expect(readFileMock).toHaveBeenCalledWith(`${kb.id}/${doc.id}-报告_v1.pdf`);
  });

  it("对象存储读取失败时返回 null（按无原文处理）", async () => {
    const kb = createKb({ name: "存储", desc: "" }, "usr_owner");
    const doc = addDocument({ kbId: kb.id, name: "a.txt", size: 1, skipEnqueue: true });
    readFileMock.mockRejectedValue(new Error("NoSuchKey"));

    await expect(readUploadedFile(doc)).resolves.toBeNull();
  });

  it("本地模式不触碰对象存储", async () => {
    enabled.mockReturnValue(false);
    const kb = createKb({ name: "存储", desc: "" }, "usr_owner");
    const doc = addDocument({ kbId: kb.id, name: "a.txt", size: 1, skipEnqueue: true });

    await expect(readUploadedFile(doc)).resolves.toBeNull();
    expect(readFileMock).not.toHaveBeenCalled();
  });
});
