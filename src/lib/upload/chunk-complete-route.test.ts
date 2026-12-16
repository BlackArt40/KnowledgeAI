// 第 2 批·数据正确性：分片上传合并后不得在请求线程解析（ADR-0002）。
//
// 回归点：complete 路由此前直接 `await parseDocument(buf)` 再 addDocument，
// 大文件把解析/切片/嵌入全压在请求线程上。改为与直传路径一致的三步：
// 建文档（skipEnqueue）→ 落盘 → 入队 doc-process。
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const enqueueMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => "job_1"));
const parseMock = vi.hoisted(() => vi.fn(async () => ({ text: "不该在请求线程里解析" })));
const saveDocFileMock = vi.hoisted(() => vi.fn(async () => "local" as const));
const currentUser = vi.hoisted(() => ({
  id: "usr_owner",
  email: "owner@knowledgeai.dev",
  name: "张明（Owner）",
  role: "owner" as const,
  workspaceId: "ws_default",
}));

vi.mock("@/lib/queue", () => ({ enqueue: enqueueMock }));
vi.mock("@/lib/rag/parser", () => ({ parseDocument: parseMock }));
vi.mock("@/lib/auth/guard", () => ({ getRequestUser: vi.fn(async () => currentUser) }));
vi.mock("@/lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage")>();
  return { ...actual, saveDocFile: saveDocFileMock };
});

import { POST } from "@/app/api/upload/chunk/[uploadId]/complete/route";
import { createKb, getDocument } from "@/lib/kb/store";
import { createSession, getSession, markChunkReceived } from "@/lib/upload/store";

const tempDirs: string[] = [];

/** 建一个本地分片会话：tempDir 下放 2 个分片文件，全部标记为已接收。 */
async function chunkedSession(kbId: string) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "kai-chunk-"));
  tempDirs.push(tempDir);
  await fs.writeFile(path.join(tempDir, "0"), "hello ");
  await fs.writeFile(path.join(tempDir, "1"), "world");
  const session = createSession({
    kbId,
    userId: currentUser.id,
    filename: "报告.md",
    fileSize: 11,
    fileType: "text/markdown",
    chunkSize: 6,
    totalChunks: 2,
    tempDir,
  });
  markChunkReceived(session.uploadId, 0, { bytes: 6 });
  markChunkReceived(session.uploadId, 1, { bytes: 5 });
  return session;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_UPLOAD_STORE__;
  enqueueMock.mockClear();
  parseMock.mockClear();
  saveDocFileMock.mockClear();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("POST /api/upload/chunk/[uploadId]/complete", () => {
  it("合并后只建文档 + 落盘 + 入队，请求线程不解析文件", async () => {
    const kb = createKb({ name: "分片上传库", desc: "" }, currentUser.id);
    const session = await chunkedSession(kb.id);

    const res = await POST(new Request("http://localhost/api/upload/chunk/x/complete", { method: "POST" }), {
      params: Promise.resolve({ uploadId: session.uploadId }),
    });
    expect(res.status).toBe(201);

    const body = (await res.json()) as { doc: { id: string; status: string; content?: string } };
    // 文档以 queued 返回：解析与索引由后台 worker 完成
    expect(body.doc.status).toBe("queued");
    expect(body.doc.content).toBeUndefined();
    expect(getDocument(body.doc.id)?.status).toBe("queued");

    // ADR-0002：请求线程不解析
    expect(parseMock).not.toHaveBeenCalled();
    // 文件先落盘（worker 按 docId 找得到），再入队
    expect(saveDocFileMock).toHaveBeenCalledTimes(1);
    expect(saveDocFileMock.mock.calls[0].slice(0, 3)).toEqual([kb.id, body.doc.id, "报告.md"]);

    // 入队是 fire-and-forget（动态 import 队列模块），等它落地再断言顺序。
    await vi.waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith("doc-process", { docId: body.doc.id })
    );
    // seed() 会为演示文档补投 doc-process，所以只能按 docId 定位本次任务
    const jobIndex = enqueueMock.mock.calls.findIndex(
      (call) => (call[1] as { docId?: string } | undefined)?.docId === body.doc.id
    );
    expect(jobIndex).toBeGreaterThanOrEqual(0);
    expect(enqueueMock.mock.invocationCallOrder[jobIndex]).toBeGreaterThan(
      saveDocFileMock.mock.invocationCallOrder[0]
    );

    // 会话与临时分片清理
    expect(getSession(session.uploadId)).toBeNull();
  });

  it("分片不完整时不建文档（400）", async () => {
    const kb = createKb({ name: "缺片库", desc: "" }, currentUser.id);
    const session = await chunkedSession(kb.id);
    // 丢掉一片，模拟中途失败
    session.receivedChunks.delete(1);

    const res = await POST(new Request("http://localhost/x", { method: "POST" }), {
      params: Promise.resolve({ uploadId: session.uploadId }),
    });
    expect(res.status).toBe(400);
    expect(parseMock).not.toHaveBeenCalled();
    expect(saveDocFileMock).not.toHaveBeenCalled();
  });
});
