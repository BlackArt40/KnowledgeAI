import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { getSession, deleteSession } from "@/lib/upload/store";
import { isStorageEnabled, validateFile, docStorageKey, saveDocFile } from "@/lib/storage";
import { completeMultipartUpload, copyS3Object, deleteFromS3 } from "@/lib/storage/s3";
import {
  getKb,
  addDocument,
  deleteDocument,
  enqueueDocProcessing,
} from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { notify } from "@/lib/notifications/store";
import { promises as fs } from "fs";
import path from "path";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ uploadId: string }> };

// POST /api/upload/chunk/[uploadId]/complete
// Merges all chunks, then hands the assembled file to the doc-process queue -
// parsing/indexing never runs on the request thread (ADR-0002), exactly like
// the direct upload path (knowledge-base/[id]/upload).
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

  // S3 mode: the multipart object is the assembled file - keep the pending
  // key so it can be renamed (copied) to the deterministic docStorageKey.
  const s3 =
    isStorageEnabled() && session.s3UploadId && session.s3Key
      ? { uploadId: session.s3UploadId, key: session.s3Key }
      : null;

  try {
    // ── Assemble the complete file ──────────────────────────────
    let buf: Buffer | undefined;

    if (s3) {
      // S3 mode: complete the multipart upload; the object is the whole file.
      const parts = Array.from(session.partETags.entries()).map(([partNumber, etag]) => ({
        partNumber,
        etag,
      }));
      await completeMultipartUpload(s3.key, s3.uploadId, parts);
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

    // ── Create the doc, store the file, then enqueue ───────────
    // M-3 / ADR-0002: 与直传路径同顺序——先建文档（skipEnqueue）拿到 docId，
    // 再把完整文件写到 docStorageKey 让 worker 能按 docId 找到它，最后才入队。
    // 解析/切片/嵌入全部发生在 doc-process worker 里，请求线程不解析文件。
    const doc = addDocument({
      kbId: session.kbId,
      name: session.filename,
      size: session.fileSize,
      skipEnqueue: true,
    });

    try {
      if (s3) {
        // 阶段 2：S3 模式把 pending 分片对象改名到 docStorageKey（kbId/docId 前缀，
        // 删除路径可由 doc 信息确定性推导），保证「对象存储为文件唯一来源」。
        await copyS3Object(s3.key, docStorageKey(session.kbId, doc.id, session.filename));
        await deleteFromS3(s3.key).catch(() => {});
      } else {
        await saveDocFile(session.kbId, doc.id, session.filename, buf!);
      }
    } catch (e) {
      // 文件没落成，worker 解析必然失败：收回文档行，按合并失败返回。
      await deleteDocument(doc.id).catch(() => {});
      return NextResponse.json(
        { error: `合并处理失败: ${e instanceof Error ? e.message : e}` },
        { status: 500 }
      );
    }

    // X5/X6: backpressure / enqueue failure marks the doc failed instead of
    // becoming an unhandled rejection (same handling as the direct path).
    enqueueDocProcessing(doc.id);

    // ── Clean up ────────────────────────────────────────────────
    if (session.tempDir) {
      await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
    }
    deleteSession(uploadId);

    notify(
      u.id,
      "kbReady",
      `知识库「${kb.name}」已接收上传`,
      `${session.filename} 已合并完成，正在后台解析与索引，完成后即可问答。`,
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
