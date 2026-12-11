import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { getSession, deleteSession } from "@/lib/upload/store";
import { isStorageEnabled, validateFile, docStorageKey } from "@/lib/storage";
import { completeMultipartUpload, downloadFromS3, copyS3Object, deleteFromS3 } from "@/lib/storage/s3";
import { getKb, addDocument, docTypeFromName, isTextLike } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { notify } from "@/lib/notifications/store";
import { parseDocument } from "@/lib/rag/parser";
import { promises as fs } from "fs";
import path from "path";

export const dynamic = "force-dynamic";

const MAX_TEXT = 2 * 1024 * 1024; // 2 MB of text indexed per file

type Params = { params: Promise<{ uploadId: string }> };

// POST /api/upload/chunk/[uploadId]/complete
// Merges all chunks, processes the document, and adds it to the KB.
export async function POST(_req: Request, { params }: Params) {
  const u = await getRequestUser(_req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { uploadId } = await params;

  const session = getSession(uploadId);
  if (!session) return NextResponse.json({ error: "上传会话不存在或已过期" }, { status: 404 });
  if (session.userId !== u.id) return NextResponse.json({ error: "无权限" }, { status: 403 });

  // Verify all chunks received
  if (session.receivedChunks.size !== session.totalChunks) {
    return NextResponse.json(
      { error: `分片不完整: ${session.receivedChunks.size}/${session.totalChunks}` },
      { status: 400 }
    );
  }

  const kb = getKb(session.kbId);
  if (!kb) return NextResponse.json({ error: "知识库不存在" }, { status: 404 });
  if (!canAccessKb(u, kb, "edit")) {
    return NextResponse.json({ error: "无编辑权限" }, { status: 403 });
  }

  // F8: re-validate the type at assembly time. The init route already checked
  // it, but this is the point where bytes become an indexed document - a
  // session created before the whitelist existed (or a tampered session) must
  // not slip through. size=0 skips the size check on purpose: the chunked tier
  // has its own (larger) MAX_CHUNKED_UPLOAD_MB ceiling enforced at init, and
  // the direct-upload MAX_UPLOAD_MB limit does not apply here.
  const typeCheck = validateFile(session.filename, 0);
  if (!typeCheck.ok) {
    return NextResponse.json({ error: typeCheck.error }, { status: 400 });
  }

  try {
    // ── Assemble the complete file ──────────────────────────────
    let buf: Buffer;

    if (isStorageEnabled() && session.s3UploadId && session.s3Key) {
      // S3 mode: complete multipart upload, then download for processing
      const parts = Array.from(session.partETags.entries()).map(([partNumber, etag]) => ({
        partNumber,
        etag,
      }));
      await completeMultipartUpload(session.s3Key, session.s3UploadId, parts);
      buf = await downloadFromS3(session.s3Key);
    } else if (session.tempDir) {
      // Local mode: merge chunk files
      const chunks: Buffer[] = [];
      for (let i = 0; i < session.totalChunks; i++) {
        // turbopackIgnore: tempDir 来自内存 store 的运行时值（init 路由已限定
        // 在 cwd/.uploads/.chunks/ 子目录），静态分析无法证明作用域会让构建期
        // tracing 扫描整个项目（含 public/ 与 node_modules），拖慢构建并膨胀部署。
        const chunkBuf = await fs.readFile(
          path.join(/*turbopackIgnore: true*/ session.tempDir, `${i}`)
        );
        chunks.push(chunkBuf);
      }
      buf = Buffer.concat(chunks);
    } else {
      return NextResponse.json({ error: "上传会话状态异常" }, { status: 500 });
    }

    // ── Parse + index ───────────────────────────────────────────
    const dtype = docTypeFromName(session.filename);
    let content: string | undefined;
    if (isTextLike(dtype)) {
      content = buf.toString("utf-8").slice(0, MAX_TEXT);
    } else {
      const parsed = await parseDocument(buf, session.filename, dtype);
      if (parsed) content = parsed.text.slice(0, MAX_TEXT);
    }

    const doc = addDocument({
      kbId: session.kbId,
      name: session.filename,
      size: session.fileSize,
      content,
    });

    // ── Clean up ────────────────────────────────────────────────
    if (session.tempDir) {
      await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
    }
    // 阶段 2：S3 模式把 pending 分片对象改名到 docStorageKey（kbId/docId 前缀，
    // 删除路径可由 doc 信息确定性推导），保证「对象存储为文件唯一来源」。
    if (isStorageEnabled() && session.s3Key) {
      const dstKey = docStorageKey(session.kbId, doc.id, session.filename);
      await copyS3Object(session.s3Key, dstKey).catch(() => {});
      await deleteFromS3(session.s3Key).catch(() => {});
    }
    deleteSession(uploadId);

    notify(
      u.id,
      "kbReady",
      `知识库「${kb.name}」处理完成`,
      `${session.filename} 已成功上传并处理，可以开始问答了。`,
      "/knowledge-base"
    );

    return NextResponse.json({ doc }, { status: 201 });
  } catch (e) {
    return NextResponse.json(
      { error: `合并处理失败: ${e instanceof Error ? e.message : e}` },
      { status: 500 }
    );
  }
}
