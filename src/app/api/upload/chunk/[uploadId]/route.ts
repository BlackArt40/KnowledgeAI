import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { getSession, markChunkReceived, deleteSession } from "@/lib/upload/store";
import { uploadPart, abortMultipartUpload } from "@/lib/storage/s3";
import { isStorageEnabled } from "@/lib/storage";
import { promises as fs } from "fs";
import path from "path";
import { readFormData } from "@/lib/http/body";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ uploadId: string }> };

/** multipart 边界/字段头的余量：请求体积上限 = 服务端下发的分片大小 + 这部分。
 *  第 0 批止血：此前 `req.formData()` 先整包进内存、再校验 chunk.size，
 *  超大分片在鉴权之后仍能打爆内存。 */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

// POST /api/upload/chunk/[uploadId]
// Upload a single chunk. Body: multipart/form-data with "chunk" (File) + "index" (number).
export async function POST(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { uploadId } = await params;

  const session = getSession(uploadId);
  if (!session) return NextResponse.json({ error: "上传会话不存在或已过期" }, { status: 404 });
  if (session.userId !== u.id) return NextResponse.json({ error: "无权限" }, { status: 403 });

  // 先按服务端下发的分片大小封顶再解析表单：体积闸门在缓冲之前，而不是之后。
  const formRead = await readFormData(req, session.chunkSize + MULTIPART_OVERHEAD_BYTES);
  if (!formRead.ok) return formRead.response;
  const form = formRead.form;

  const chunk = form.get("chunk");
  const indexStr = form.get("index");
  if (!(chunk instanceof File) || indexStr === null) {
    return NextResponse.json({ error: "缺少 chunk 或 index" }, { status: 400 });
  }

  const index = parseInt(indexStr.toString(), 10);
  if (isNaN(index) || index < 0 || index >= session.totalChunks) {
    return NextResponse.json({ error: `无效的分片索引: ${index}` }, { status: 400 });
  }

  // ── F7: enforce the DECLARED chunk size before buffering anything ────────
  // Every size limit used to come from the client's own declaration
  // (fileSize/totalChunks), while the individual chunk was unbounded: a client
  // could declare `fileSize: 1` and then post an arbitrarily large chunk,
  // blowing up request memory and the disk/S3 bucket. The server now validates
  // the actual payload against the size it handed out at init.
  if (chunk.size > session.chunkSize) {
    return NextResponse.json(
      {
        error: `分片过大: ${chunk.size} 字节，上限 ${session.chunkSize} 字节`,
        maxChunkSize: session.chunkSize,
      },
      { status: 413 }
    );
  }

  // Already received? Skip (idempotent for resume)
  if (session.receivedChunks.has(index)) {
    return NextResponse.json({ index, received: true, skipped: true });
  }

  // Cumulative cross-check: the chunks together may not exceed the declared
  // total. The reference client slices exactly (last slice = remainder), so
  // any overage means the declaration was forged.
  const alreadyBytes = session.receivedBytes ?? 0;
  if (alreadyBytes + chunk.size > session.fileSize) {
    return NextResponse.json(
      { error: `分片总量超出声明的文件大小: ${alreadyBytes + chunk.size} > ${session.fileSize}` },
      { status: 413 }
    );
  }

  const data = Buffer.from(await chunk.arrayBuffer());

  if (isStorageEnabled() && session.s3UploadId && session.s3Key) {
    // S3 mode: upload part
    try {
      const etag = await uploadPart(session.s3Key, session.s3UploadId, index + 1, data);
      markChunkReceived(uploadId, index, { etag, bytes: data.byteLength });
    } catch (e) {
      return NextResponse.json(
        { error: `S3 分片上传失败: ${e instanceof Error ? e.message : e}` },
        { status: 500 }
      );
    }
  } else if (session.tempDir) {
    // Local mode: save chunk file
    await fs.writeFile(path.join(session.tempDir, `${index}`), data);
    markChunkReceived(uploadId, index, { bytes: data.byteLength });
  } else {
    return NextResponse.json({ error: "上传会话状态异常" }, { status: 500 });
  }

  return NextResponse.json({
    index,
    received: true,
    progress: session.receivedChunks.size,
    total: session.totalChunks,
  });
}

// DELETE /api/upload/chunk/[uploadId]
// Abort an upload session and clean up.
export async function DELETE(_req: Request, { params }: Params) {
  const u = await getRequestUser(_req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { uploadId } = await params;

  const session = getSession(uploadId);
  if (!session) return NextResponse.json({ error: "上传会话不存在" }, { status: 404 });
  if (session.userId !== u.id) return NextResponse.json({ error: "无权限" }, { status: 403 });

  // Clean up
  if (isStorageEnabled() && session.s3UploadId && session.s3Key) {
    try {
      await abortMultipartUpload(session.s3Key, session.s3UploadId);
    } catch {
      // Best-effort cleanup
    }
  } else if (session.tempDir) {
    await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
  }

  deleteSession(uploadId);
  return NextResponse.json({ aborted: true });
}
