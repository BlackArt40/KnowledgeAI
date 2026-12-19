// ---------------------------------------------------------------------------
// Storage - file upload abstraction (local filesystem or S3-compatible).
//
// When S3_ENDPOINT + S3_ACCESS_KEY + S3_SECRET_KEY are set -> upload to S3 /
// MinIO / Cloudflare R2 using @aws-sdk/client-s3.
// Otherwise -> save to local .uploads/ directory (demo mode).
//
// File type whitelist + size limits are enforced regardless of backend.
// ---------------------------------------------------------------------------

import { promises as fs } from "fs";
import path from "path";
import { getS3Config, uploadToS3, downloadFromS3, deleteFromS3 } from "./s3";

export function isStorageEnabled(): boolean {
  return getS3Config() !== null;
}

// ── 阶段 2 服务拆分：文档对象 key 派生 ─────────────────────────────────────
// 上传（直传 + 分片 rename）与删除共用同一确定性 key：`${kbId}/${docId}-${safeName}`。
// 删除时无需持久化 objectKey —— 由 kbId/docId/name 推导（与本地 `.uploads` 命名一致）。
const SAFE_NAME_RE = /[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g;

export function docStorageKey(kbId: string, docId: string, filename: string): string {
  const safeName = filename.replace(SAFE_NAME_RE, "_");
  return `${kbId}/${docId}-${safeName}`;
}

/**
 * 保存文档文件：S3 模式写对象（docStorageKey），本地模式写
 * `.uploads/<kbId>/<docId>-<safeName>`（与既有本地命名兼容）。
 * 返回写入的后端类型。
 */
export async function saveDocFile(
  kbId: string,
  docId: string,
  filename: string,
  data: Buffer | Uint8Array
): Promise<"s3" | "local"> {
  const key = docStorageKey(kbId, docId, filename);
  if (isStorageEnabled()) {
    await uploadToS3(key, data);
    return "s3";
  }
  const kbDir = path.join(process.cwd(), ".uploads", kbId);
  await fs.mkdir(kbDir, { recursive: true });
  await fs.writeFile(path.join(kbDir, `${docId}-${filename.replace(SAFE_NAME_RE, "_")}`), data);
  return "local";
}

/** 删除文档文件：S3 模式删对象，本地模式删文件（缺失时静默）。 */
export async function deleteDocFile(kbId: string, docId: string, filename: string): Promise<void> {
  const key = docStorageKey(kbId, docId, filename);
  if (isStorageEnabled()) {
    await deleteFromS3(key).catch(() => {});
    return;
  }
  const safeName = filename.replace(SAFE_NAME_RE, "_");
  await fs.unlink(path.join(process.cwd(), ".uploads", kbId, `${docId}-${safeName}`)).catch(() => {});
}

/**
 * 清理知识库的本地临时上传目录（P1-1：删除知识库时的文件清理也收口到存储
 * 抽象，业务模块不再直接 `fs.rm(.uploads/<kbId>)`）。
 * S3 模式文档对象由 deleteDocFile 逐个删除；对象前缀下的分片残留不在本函数
 * 职责内（见 ADR 阶段 2 的清理边界）。containment 检查防越界删除。
 */
export async function deleteKbUploads(kbId: string): Promise<void> {
  if (isStorageEnabled()) return;
  const base = path.resolve(process.cwd(), ".uploads");
  const dir = path.resolve(base, kbId);
  if (!dir.startsWith(base + path.sep)) return;
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

// ── File validation ──────────────────────────────────────────────────────

const ALLOWED_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".json",
  ".pdf", ".doc", ".docx", ".ppt", ".pptx",
  ".xls", ".xlsx",
  ".html", ".htm",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp",
  // P7-4: 视频字幕文件
  ".srt", ".vtt",
]);

const MAX_FILE_SIZE = parseInt(process.env.MAX_UPLOAD_MB || "50", 10) * 1024 * 1024;

export function validateFile(filename: string, size: number): { ok: boolean; error?: string } {
  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return { ok: false, error: `不支持的文件类型: ${ext}。允许: ${[...ALLOWED_EXTENSIONS].join(", ")}` };
  }
  if (size > MAX_FILE_SIZE) {
    return { ok: false, error: `文件过大: ${(size / 1024 / 1024).toFixed(1)}MB。上限: ${MAX_FILE_SIZE / 1024 / 1024}MB` };
  }
  return { ok: true };
}

// ── Core operations ──────────────────────────────────────────────────────

/** Resolve a key under the local uploads root - containment-checked so a
 *  crafted key (`../`) can never address files outside .uploads. */
function uploadsPath(key: string): string {
  const base = path.resolve(process.cwd(), ".uploads");
  const p = path.resolve(base, key);
  if (!p.startsWith(base + path.sep)) {
    throw new Error(`非法文件 key: ${key.slice(0, 40)}`);
  }
  return p;
}

/** Read a file as a Buffer. */
export async function readFile(key: string): Promise<Buffer> {
  if (isStorageEnabled()) {
    return downloadFromS3(key);
  }
  return fs.readFile(uploadsPath(key));
}
