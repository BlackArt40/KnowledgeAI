// ---------------------------------------------------------------------------
// Document processing pipeline (P1-1 split from kb/store.ts).
//
// startProcessing dispatches the doc to the background job queue so the upload
// request returns immediately. The queue handler (src/lib/queue/handlers.ts)
// calls processDocInQueue() which runs the real parse -> chunk -> index
// pipeline with progress updates. Replaces the old in-request setTimeout
// simulator that blocked the request thread.
// ---------------------------------------------------------------------------
import type { KnowledgeBase, KbDocument, DocStatus } from "./types";
import { getKbStore, type KbStoreState } from "./state";
import { DEFAULT_SETTINGS, estimateChunks, isTextLike, MAX_TEXT } from "./meta";
import { readUploadedFile } from "./files";
import { persistDoc } from "@/lib/db/persist";
import { publish } from "@/lib/realtime/bus";
import { indexDocument } from "@/lib/rag/indexer";
import { QueueBackpressureError } from "@/lib/queue-errors";
import { log } from "@/lib/obs/log";

export function startProcessing(docId: string) {
  void import("@/lib/queue")
    // P6-1: forward the request's trace id (when the upload ran under a
    // traced route) so the background doc-process stage continues the trace.
    .then(async ({ enqueue }) => {
      const { currentTraceCtx } = await import("@/lib/obs/context");
      const traceId = currentTraceCtx()?.traceId;
      await enqueue("doc-process", traceId ? { docId, traceId } : { docId });
    })
    .catch((e) => {
      log.error({ err: e }, "[kb] failed to enqueue doc-process");
      // X5/X6: tell backpressure apart from a real enqueue failure so the doc
      // error is actionable ("retry later" vs "queue failed").
      markDocFailed(
        docId,
        e instanceof QueueBackpressureError ? "队列繁忙，未开始解析（请稍后重试）" : "排队失败"
      );
    });
}

/** Mark a doc as failed because it never reached the queue (backpressure
 *  rejection / queue error). Shared by startProcessing()'s catch and the
 *  upload route's fire-and-forget enqueue; persisted so the state survives a
 *  restart. */
export function markDocFailed(docId: string, error: string): void {
  const doc = getKbStore().docs.get(docId);
  if (!doc) return;
  doc.status = "failed";
  doc.error = error;
  getKbStore().docs.set(docId, doc);
  void persistDoc(doc);
}

/** 写入阶段状态：内存 + 写穿（跨进程可见）+ SSE 广播（P4-1）。 */
function writeStage(
  store: KbStoreState,
  docId: string,
  status: DocStatus,
  from: number,
  to: number,
  progress: number
): void {
  const d = store.docs.get(docId);
  if (!d) return;
  d.status = status;
  d.progress = Math.round(from + ((to - from) * progress) / 100);
  store.docs.set(docId, d);
  // Cross-process: persist every stage so a separate worker's progress is
  // visible to the web process (which reloads non-terminal states on read).
  void persistDoc(d);
  // P4-1: broadcast doc progress so viewers see processing live.
  publish(`kb:${d.kbId}`, {
    type: "doc_status",
    kbId: d.kbId,
    docId,
    status: d.status,
    progress: d.progress,
  });
}

/**
 * 解析阶段：补齐正文（对象存储 / 本地卷 + 真实解析器）。
 * M-3: 上传路由只落盘并入队，文本抽取全部在队列里做，避免阻塞请求线程。
 * NOTE: with a separate BullMQ worker process, .uploads must be a shared
 * volume (docker-compose mounts it into both web and worker services).
 */
async function loadDocContent(store: KbStoreState, doc: KbDocument, docId: string): Promise<void> {
  if (doc.content || doc.type === "web") return;
  const buf = await readUploadedFile(doc);
  if (!buf) return;
  if (isTextLike(doc.type)) {
    doc.content = buf.toString("utf-8").slice(0, MAX_TEXT);
  } else {
    const { parseDocument } = await import("@/lib/rag/parser");
    const parsed = await parseDocument(buf, doc.name, doc.type);
    if (parsed) doc.content = parsed.text.slice(0, MAX_TEXT);
  }
  store.docs.set(docId, doc);
  void persistDoc(doc);
}

/** 索引阶段：切片 + 向量化，回填真实切片数/向量缺失标记，并触发图谱与 webhook。 */
async function indexReadyDoc(
  store: KbStoreState,
  d: KbDocument,
  kb: KnowledgeBase,
  docId: string
): Promise<void> {
  const outcome = await indexDocument(d, kb.settings).catch((e) => {
    log.error({ err: e }, "[kb] index error");
    return null;
  });
  // 索引完成后用真实切片数覆盖估算值（estimateChunks 只用于处理中的进度展示）
  if (outcome && outcome.chunks > 0) d.chunks = outcome.chunks;
  // 向量缺失：正文与 BM25 已写入、但向量没写进索引（跨 embedding 空间，
  // 或索引整体抛错导致 outcome 为 null）。此时检索退化为纯 BM25，标记经 API
  // 暴露给 UI 提示「重建索引」。`skipped: "empty"`（没有可索引正文）不算缺失。
  d.vectorMissing = !outcome?.vectorIndexed && outcome?.skipped !== "empty";
  store.docs.set(docId, d);
  void persistDoc(d);
  // P7-3: knowledge-graph extraction (entities + relations) for GraphRAG
  // and the graph visualization. Fire-and-forget - graph is auxiliary.
  // P1-3: loaded lazily so the KB module does not statically depend on the
  // kg module (breaks the kg -> db -> ... -> kb -> kg cycle).
  void import("@/lib/kg/store")
    .then(({ indexDocGraph }) => indexDocGraph(kb.id, d.id, d.content ?? ""))
    .catch((e) => log.warn({ err: e }, "[kb] graph index error"));
  // P7-1: notify webhook subscribers when a document becomes queryable.
  const { emitWebhookEvent } = await import("@/lib/webhooks/store");
  void emitWebhookEvent(kb.workspaceId, "kb.ready", {
    kbId: kb.id,
    kbName: kb.name,
    docId: d.id,
    docName: d.name,
    chunks: d.chunks,
    status: "ready",
  }).catch((e) => log.warn({ err: e }, "[kb] webhook emit failed"));
}

/**
 * Run the document processing pipeline in the queue worker context.
 * Updates doc status/progress through parsing -> chunking -> vectorizing ->
 * ready, then indexes into the vector + BM25 stores. Exported for the queue
 * handler; request handlers should use addDocument() which enqueues.
 */
export async function processDocInQueue(docId: string): Promise<void> {
  const store = getKbStore();
  const doc = store.docs.get(docId);
  if (!doc) throw new Error(`Document not found: ${docId}`);

  // 阶段推进只发状态事件，不再为进度动画空转 sleep：早期每篇固定睡
  // 1400+1400+2000ms，内存队列并发 3 时吞吐被钉死在约 37 篇/分钟，与文档
  // 大小无关。真实的解析与索引耗时本身就构成进度间隔。
  const tick = (status: DocStatus, from: number, to: number) => {
    const d = store.docs.get(docId);
    if (!d || d.status === "failed") return;
    writeStage(store, docId, status, from, to, 100);
  };

  try {
    await loadDocContent(store, doc, docId);

    tick("parsing", 2, 30);

    const kb = store.kbs.get(doc.kbId);
    if (kb && doc.chunks === 0) {
      doc.chunks = estimateChunks(doc, kb.settings ?? DEFAULT_SETTINGS);
    }

    tick("chunking", 30, 60);
    tick("vectorizing", 60, 100);

    const d = store.docs.get(docId);
    if (!d) return;
    d.status = "ready";
    d.progress = 100;
    store.docs.set(docId, d);
    void persistDoc(d);

    if (kb) await indexReadyDoc(store, d, kb, docId);
  } catch (err) {
    const failed = store.docs.get(docId);
    if (failed) {
      failed.status = "failed";
      failed.error = err instanceof Error ? err.message : "处理失败";
      store.docs.set(docId, failed);
      void persistDoc(failed);
    }
    throw err;
  }
}
