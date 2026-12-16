import { NextResponse } from "next/server";
import { getKb, addDocument, deleteDocument, markDocFailed } from "@/lib/kb/store";
import type { KbDocument } from "@/lib/kb/types";
import { canAccessKb } from "@/lib/team/store";
import { getConfig } from "@/lib/admin/store";
import { notify } from "@/lib/notifications/store";
import { getRequestUser } from "@/lib/auth/guard";
import { validateFile, saveDocFile } from "@/lib/storage";
import { fetchUrlContent } from "@/lib/rag/fetcher";
import { withApiTrace } from "@/lib/obs/trace";
import { log } from "@/lib/obs/log";
import { ImportUrlRequest } from "@kai/shared/contracts/kb";
import { parseBody, readFormData } from "@/lib/http/body";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** 单次上传请求最多接收的文件数：仅用于推算 multipart 请求体上限（不是产品限额，
 *  单文件上限仍是 `config.maxUploadMb`）。第 0 批止血：先按请求体积封顶，
 *  再解析表单，避免登录用户用一个超大 body 打爆内存。 */
const MAX_FILES_PER_REQUEST = 10;

// POST /api/knowledge-base/[id]/upload
// multipart/form-data "files" (one or more) OR JSON { url, name } for a web link.
async function handleUpload(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await params;
  const kb = getKb(id);
  if (!kb) return NextResponse.json({ error: "知识库不存在" }, { status: 404 });
  if (!canAccessKb(u, kb, "edit"))
    return NextResponse.json({ error: "无编辑权限" }, { status: 403 });

  const contentType = req.headers.get("content-type") ?? "";

  // ---- web link via JSON ----
  if (contentType.includes("application/json")) {
    const parsed = await parseBody(req, ImportUrlRequest);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const link = body.url.trim();
    // Fetch the page content so the link can be chunked + indexed like a file.
    const fetched = await fetchUrlContent(link);
    const doc = addDocument({
      kbId: id,
      name: body.name?.trim() || fetched?.title || link,
      size: fetched?.text.length ?? -1,
      url: link,
      content: fetched?.text,
    });
    notify(
      u.id,
      "kbReady",
      `知识库「${kb.name}」已添加网页`,
      fetched
        ? `${doc.name} 已添加，正在后台解析与索引。`
        : `${link} 已添加，但未能抓取页面内容（可能需要稍后重试）。`,
      "/knowledge-base"
    );
    return NextResponse.json({ docs: [doc] }, { status: 201 });
  }

  if (!contentType.includes("multipart/form-data")) {
    return NextResponse.json({ error: "仅支持 multipart/form-data 或 JSON" }, { status: 415 });
  }

  const maxFileBytes = getConfig().maxUploadMb * 1024 * 1024;
  const formRead = await readFormData(req, maxFileBytes * MAX_FILES_PER_REQUEST);
  if (!formRead.ok) return formRead.response;
  const form = formRead.form;

  const files = form.getAll("files").filter((f): f is File => f instanceof File);
  if (files.length === 0) {
    return NextResponse.json({ error: "未检测到文件" }, { status: 400 });
  }

  const created: KbDocument[] = [];
  const errors: string[] = [];

  for (const file of files) {
    // F8: this is the MAIN upload path, and it never validated the file type -
    // the extension whitelist in lib/storage was effectively dead code here
    // (only the chunked init route called it).
    const validation = validateFile(file.name, file.size);
    if (!validation.ok) {
      errors.push(`${file.name}: ${validation.error}`);
      continue;
    }
    if (file.size > maxFileBytes) {
      errors.push(`${file.name} 超过 ${getConfig().maxUploadMb}MB 限制`);
      continue;
    }
    // M-3: read the file as a stream instead of one big arrayBuffer() so a
    // large upload never balloons the request thread's memory (OOM guard).
    const chunks: Buffer[] = [];
    try {
      const reader = file.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
    } catch {
      errors.push(`${file.name} 读取失败`);
      continue;
    }
    const buf = Buffer.concat(chunks);
    // M-3: create the doc FIRST (skip the auto-enqueue) so the background
    // doc-process worker can locate the file by docId, then write the file,
    // then enqueue - parsing now happens in the queue, not the request thread.
    const doc = addDocument({ kbId: id, name: file.name, size: file.size, skipEnqueue: true });
    try {
      // 阶段 2：存储抽象统一落盘 —— S3 模式写对象（docStorageKey），
      // 本地模式写 `.uploads/<kbId>/<docId>-<safeName>`（回退，仅单体模式）。
      await saveDocFile(id, doc.id, file.name, buf);
    } catch {
      errors.push(`${file.name} 保存失败`);
      await deleteDocument(doc.id).catch(() => {});
      continue;
    }
    // Enqueue only after the file is on disk (no parse race). X5/X6: a
    // backpressure rejection (or queue error) must not become an unhandled
    // rejection - mark the doc failed with an actionable message instead.
    void import("@/lib/queue")
      .then(async ({ enqueue, QueueBackpressureError }) => {
        try {
          await enqueue("doc-process", { docId: doc.id });
        } catch (err) {
          log.warn({ err }, "[upload] doc-process enqueue failed");
          markDocFailed(
            doc.id,
            err instanceof QueueBackpressureError ? "队列繁忙，未开始解析（请稍后重试）" : "排队失败"
          );
        }
      })
      .catch((err) => log.error({ err }, "[upload] queue module load failed"));
    created.push(doc);
  }

  if (created.length > 0) {
    // L-3: M-3 moved parsing into the background queue, so the upload route
    // only confirms the files were accepted + enqueued - NOT that they are
    // ready to query. The kb.ready webhook + the doc status SSE still fire
    // when indexing actually completes (or fails).
    notify(
      u.id,
      "kbReady",
      `知识库「${kb.name}」已接收上传`,
      `${created.length} 篇文档已上传，正在后台解析与索引${errors.length > 0 ? `（${errors.length} 篇失败）` : ""}，完成后即可问答。`,
      "/knowledge-base"
    );
  }
  return NextResponse.json({ docs: created, errors }, { status: 201 });
}

// P6-1: request tracing + SLI metrics for the upload route.
export async function POST(req: Request, ctx: Params) {
  return withApiTrace(req, "api /api/knowledge-base/[id]/upload", () => handleUpload(req, ctx));
}
