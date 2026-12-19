import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { validateFile } from "@/lib/storage";
import { isStorageEnabled } from "@/lib/storage";
import { createMultipartUpload } from "@/lib/storage/s3";
import { createSession, getChunkSize, getActiveUploadIds } from "@/lib/upload/store";
import { cleanupOrphanedChunks } from "@/lib/storage/cleanup";
import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { ChunkedUploadInitRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiForbidden, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// POST /api/upload/chunk/init
// Body: { kbId, filename, fileSize }
// Initializes a chunked upload session.
export const POST = withRoute("POST /api/upload/chunk/init", handlePOST);
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const parsed = await parseBody(req, ChunkedUploadInitRequest);
  if (!parsed.ok) return parsed.response;

  const { kbId, filename, fileSize } = parsed.data;

  const kb = getKb(kbId);
  if (!kb) return apiNotFound("知识库不存在");
  if (!canAccessKb(u, kb, "edit")) {
    return apiForbidden("无编辑权限");
  }

  // Validate file type (whitelist) + chunked size limit (larger than direct upload)
  const validation = validateFile(filename, 0); // size=0 skips size check, validates type only
  if (!validation.ok) {
    return apiBadRequest(validation.error);
  }
  const chunkedMax = parseInt(process.env.MAX_CHUNKED_UPLOAD_MB || "500", 10) * 1024 * 1024;
  if (fileSize > chunkedMax) {
    return apiBadRequest(
      `文件过大: ${(fileSize / 1024 / 1024).toFixed(1)}MB。分片上传上限: ${chunkedMax / 1024 / 1024}MB`
    );
  }

  // Lazy cleanup: remove orphaned chunk dirs (fire-and-forget)
  void cleanupOrphanedChunks(getActiveUploadIds());

  const chunkSize = getChunkSize();
  const totalChunks = Math.ceil(fileSize / chunkSize);

  let s3UploadId: string | null = null;
  let s3Key: string | null = null;
  let tempDir: string | null = null;

  if (isStorageEnabled()) {
    // S3 mode: initiate multipart upload
    const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".")) : "";
    s3Key = `${randomUUID()}${ext}`;
    try {
      s3UploadId = await createMultipartUpload(s3Key);
    } catch (e) {
      return apiInternalError(`S3 分片上传初始化失败: ${e instanceof Error ? e.message : e}`);
    }
  } else {
    // Local mode: create temp directory for chunks
    tempDir = path.join(process.cwd(), ".uploads", ".chunks", randomUUID());
    await fs.mkdir(tempDir, { recursive: true });
  }

  const session = createSession({
    kbId,
    userId: u.id,
    filename,
    fileSize,
    fileType: filename.includes(".") ? filename.slice(filename.lastIndexOf(".")) : "",
    chunkSize,
    totalChunks,
    s3UploadId,
    s3Key,
    tempDir,
  });

  return NextResponse.json({
    uploadId: session.uploadId,
    chunkSize,
    totalChunks,
  });
}
