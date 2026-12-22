// 回归：删除类写操作必须先落库再改内存 —— DB 删除失败时抛错且保留内存，
// 不再出现「状态已删、重启后 DB 行复活」的半损坏状态。
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteKbFromDb: vi.fn(async () => true),
  deleteDocFromDb: vi.fn(async () => true),
}));

vi.mock("@/lib/db/persist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/persist")>();
  return {
    ...actual,
    deleteKbFromDb: mocks.deleteKbFromDb,
    deleteDocFromDb: mocks.deleteDocFromDb,
  };
});

vi.mock("@/lib/queue", () => ({
  enqueue: vi.fn(async () => {}),
}));

vi.mock("@/lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage")>();
  return {
    ...actual,
    deleteDocFile: vi.fn(async () => {}),
    deleteKbUploads: vi.fn(async () => {}),
    isStorageEnabled: () => false,
  };
});

import {
  addDocument,
  createKb,
  getDocument,
  getKb,
  listDocuments,
} from "./store";
import { deleteDocument, deleteKb } from "./lifecycle";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_KG_STORE__;
  mocks.deleteKbFromDb.mockReset();
  mocks.deleteKbFromDb.mockResolvedValue(true);
  mocks.deleteDocFromDb.mockReset();
  mocks.deleteDocFromDb.mockResolvedValue(true);
});

describe("delete persistence ordering", () => {
  it("deleteKb aborts and keeps memory when DB delete fails", async () => {
    const kb = createKb({ name: "持久化失败", desc: "" }, "usr_owner");
    addDocument({ kbId: kb.id, name: "a.txt", size: 3, content: "abc", skipEnqueue: true });
    mocks.deleteKbFromDb.mockResolvedValueOnce(false);

    await expect(deleteKb(kb.id)).rejects.toThrow(/DB delete failed/);
    expect(getKb(kb.id)).toBeTruthy();
    expect(listDocuments(kb.id)).toHaveLength(1);
  });

  it("deleteKb removes memory after DB delete succeeds", async () => {
    const kb = createKb({ name: "删除成功", desc: "" }, "usr_owner");
    addDocument({ kbId: kb.id, name: "b.txt", size: 3, content: "abc", skipEnqueue: true });

    await expect(deleteKb(kb.id)).resolves.toBe(true);
    expect(getKb(kb.id)).toBeUndefined();
    expect(mocks.deleteKbFromDb).toHaveBeenCalledWith(kb.id);
  });

  it("deleteDocument aborts and keeps the doc when DB delete fails", async () => {
    const kb = createKb({ name: "文档删库失败", desc: "" }, "usr_owner");
    const doc = addDocument({ kbId: kb.id, name: "c.txt", size: 3, content: "abc", skipEnqueue: true });
    mocks.deleteDocFromDb.mockResolvedValueOnce(false);

    await expect(deleteDocument(doc.id)).rejects.toThrow(/DB delete failed/);
    expect(getDocument(doc.id)).toBeTruthy();
  });

  it("deleteDocument removes memory after DB delete succeeds", async () => {
    const kb = createKb({ name: "文档删除成功", desc: "" }, "usr_owner");
    const doc = addDocument({ kbId: kb.id, name: "d.txt", size: 3, content: "abc", skipEnqueue: true });

    await expect(deleteDocument(doc.id)).resolves.toBe(true);
    expect(getDocument(doc.id)).toBeUndefined();
    expect(mocks.deleteDocFromDb).toHaveBeenCalledWith(doc.id);
  });
});
