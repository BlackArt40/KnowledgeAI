// ---------------------------------------------------------------------------
// 知识库文档原文读取（2026-12-17 P1-1：从 kb/store.ts 拆出，store 不再直接
// 操作 `.uploads` 目录）。
//
// 读取策略：S3 模式按 docStorageKey 走对象存储（本机 `.uploads` 没有副本）；
// 本地模式回退 `.uploads/<kbId>/<docId>-*` 扫描（兼容早期未做文件名清洗的
// 上传）。失败返回 null，由调用方按「无原文」处理。
// ---------------------------------------------------------------------------

import { promises as fs } from "fs";
import path from "path";
import type { KbDocument } from "./types";
import { isStorageEnabled, readFile, docStorageKey } from "@/lib/storage";

/** Locate the uploaded file for a doc (.uploads/<kbId>/<docId>-*) and return
 *  its absolute path, or null. Used by readUploadedFile when local storage is
 *  active (S3 mode reads the object by docStorageKey instead). */
async function getUploadedFilePath(doc: KbDocument): Promise<string | null> {
  const base = path.resolve(process.cwd(), ".uploads");
  const dir = path.resolve(base, doc.kbId);
  if (!dir.startsWith(base + path.sep)) return null; // containment: never leave .uploads
  try {
    const entries = await fs.readdir(dir);
    const match = entries.find((f) => f.startsWith(`${doc.id}-`));
    if (!match) return null;
    const file = path.resolve(dir, match);
    if (!file.startsWith(dir + path.sep)) return null;
    return file;
  } catch {
    return null;
  }
}

/** 读取文档原始文件：S3 模式走对象存储，本地模式回退 `.uploads`。失败返回
 *  null，由调用方按「无原文」处理。exported for tests（wiring 由
 *  store-s3-read.test.ts 锁定）。 */
export async function readUploadedFile(doc: KbDocument): Promise<Buffer | null> {
  if (isStorageEnabled()) {
    // key 与 saveDocFile 共用 docStorageKey，删除/回读不需要持久化 objectKey。
    try {
      return await readFile(docStorageKey(doc.kbId, doc.id, doc.name));
    } catch {
      return null;
    }
  }
  const file = await getUploadedFilePath(doc);
  if (!file) return null;
  try {
    return await fs.readFile(file);
  } catch {
    return null;
  }
}
