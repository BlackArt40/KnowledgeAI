// ---------------------------------------------------------------------------
// In-memory KB store (demo, persisted on globalThis for dev HMR).
//
// Split: state/meta/seed/processing live in sibling modules
// (state.ts / meta.ts / seed.ts / processing.ts); delete orchestration lives in
// ./lifecycle.ts. This file owns the in-memory CRUD + OCC + document permission
// surface; mutations go through commitKb()/commitDoc() so memory, write-through
// persistence and SSE events stay in lockstep.
// ---------------------------------------------------------------------------
import type { KnowledgeBase, KbDocument, KbSettings } from "./types";
import { persistKb, persistDoc, persistDocs } from "@/lib/db/persist";
import { publish } from "@/lib/realtime/bus";
import { getKbAccessFacts } from "@/lib/team/store";
import { decideDocAccess } from "@/lib/auth/policy";
import { DEFAULT_WORKSPACE_ID } from "@/lib/workspace/store";
import { uid } from "@/lib/ids";
import type { DocAccess } from "@/lib/team/types";
import { log } from "@/lib/observability/log";
import { getKbStore } from "./state";
import { DEFAULT_SETTINGS, docTypeFromName, MAX_DOC_CONTENT } from "./meta";
import { seedKbStore } from "./seed";
import { startProcessing } from "./processing";

// Compatibility re-exports (callers/tests import these from `@/lib/kb/store`).
export { readUploadedFile } from "./files";
export { docTypeFromName, isTextLike, MAX_DOC_CONTENT } from "./meta";
export { markDocFailed, processDocInQueue } from "./processing";

// ---------------------------------------------------------------------------
// Write-through helpers: every mutation must update memory, persist, and
// publish its SSE event through one of these (never hand-roll the 3 steps).
// ---------------------------------------------------------------------------
function commitKb(kb: KnowledgeBase, event?: Record<string, unknown>): void {
  getKbStore().kbs.set(kb.id, kb);
  void persistKb(kb);
  if (event) publish(`kb:${kb.id}`, event);
}

function commitDoc(doc: KbDocument, event?: Record<string, unknown>): void {
  getKbStore().docs.set(doc.id, doc);
  void persistDoc(doc);
  if (event) publish(`kb:${doc.kbId}`, event);
}

/** Remove a KB + its documents from memory (caller already deleted DB + vectors). */
export function removeKbFromMemory(id: string): KnowledgeBase | null {
  const store = getKbStore();
  const kb = store.kbs.get(id);
  if (!kb) return null;
  for (const doc of [...store.docs.values()]) {
    if (doc.kbId === id) store.docs.delete(doc.id);
  }
  store.kbs.delete(id);
  return kb;
}

/** Remove one document from memory (caller already deleted DB + vectors). */
export function removeDocumentFromMemory(docId: string): KbDocument | null {
  const store = getKbStore();
  const doc = store.docs.get(docId);
  if (!doc) return null;
  store.docs.delete(docId);
  return doc;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
export function listKbs(ownerId?: string): KnowledgeBase[] {
  seedKbStore();
  const all = Array.from(getKbStore().kbs.values());
  const filtered = ownerId ? all.filter((kb) => kb.ownerId === ownerId) : all;
  return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** List ALL knowledge bases regardless of owner (for team-level features).
 *  Pass a workspaceId to scope to one tenant. */
export function listAllKbs(workspaceId?: string): KnowledgeBase[] {
  seedKbStore();
  const all = Array.from(getKbStore().kbs.values());
  const filtered = workspaceId ? all.filter((kb) => kb.workspaceId === workspaceId) : all;
  return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getKb(id: string): KnowledgeBase | undefined {
  seedKbStore();
  return getKbStore().kbs.get(id);
}

/** 只接受可直接用于 CSS `background` 的颜色字面量。历史行里的 Tailwind 类片段
 *  （如 `from-indigo-500/15`）不再生成也不透传——统一留空，由前端 kb-color.ts
 *  回退到哈希调色板；列本身保留读兼容，删列另议。 */
const CSS_COLOR_RE = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\(.+\))$/i;

function normalizeKbColor(raw?: string): string {
  const value = (raw ?? "").trim();
  return CSS_COLOR_RE.test(value) ? value : "";
}

export function createKb(
  input: { name: string; desc: string; color?: string; initial?: string },
  ownerId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): KnowledgeBase {
  seedKbStore();
  const kb: KnowledgeBase = {
    id: uid("kb"),
    name: input.name.trim() || "未命名知识库",
    desc: input.desc.trim(),
    color: normalizeKbColor(input.color),
    initial: (input.initial ?? input.name.trim()).charAt(0) || "K",
    ownerId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    settings: { ...DEFAULT_SETTINGS },
    version: 1,
    workspaceId,
  };
  commitKb(kb);
  return kb;
}

/**
 * Update KB settings with optimistic concurrency: pass `baseVersion`
 * (the version the client last saw); if the KB has moved on, returns
 * `{ conflict: true }` instead of silently overwriting. On success the
 * version is bumped and a `settings` event is broadcast on `kb:<id>`.
 */
export function updateKb(
  id: string,
  patch: Partial<KbSettings> & { name?: string; desc?: string },
  opts?: { baseVersion?: number; actor?: string }
): { kb: KnowledgeBase; conflict: boolean } | undefined {
  seedKbStore();
  const kb = getKbStore().kbs.get(id);
  if (!kb) return undefined;
  if (opts?.baseVersion !== undefined && kb.version !== opts.baseVersion) {
    return { kb, conflict: true };
  }
  const { name, desc, ...settings } = patch;
  if (name !== undefined) kb.name = name;
  if (desc !== undefined) kb.desc = desc;
  kb.settings = { ...kb.settings, ...settings };
  kb.version = (kb.version ?? 1) + 1;
  kb.updatedAt = Date.now();
  commitKb(kb, {
    type: "settings",
    kbId: id,
    settings: kb.settings,
    version: kb.version,
    actor: opts?.actor ?? null,
  });
  return { kb, conflict: false };
}

// Sum of all document sizes across every KB (bytes). Web links (size -1) are
// excluded. Used for real org-level storage metering on the dashboard.
export function totalStorageBytes(ownerId?: string): number {
  seedKbStore();
  const kbs = Array.from(getKbStore().kbs.values());
  const kbIds = new Set(
    (ownerId ? kbs.filter((k) => k.ownerId === ownerId) : kbs).map((k) => k.id)
  );
  let total = 0;
  for (const d of getKbStore().docs.values()) {
    if (kbIds.has(d.kbId) && d.size > 0) total += d.size;
  }
  return total;
}

export function listDocuments(kbId: string): KbDocument[] {
  seedKbStore();
  return Array.from(getKbStore().docs.values())
    .filter((d) => d.kbId === kbId)
    .sort((a, b) => b.uploadedAt - a.uploadedAt);
}

export function getDocument(docId: string): KbDocument | undefined {
  seedKbStore();
  return getKbStore().docs.get(docId);
}

// ── document-level permission checks ────────────────────────────────
// Inheritance chain: doc.access (override) -> KB access -> default by name.
// Owner always has full access; a document set to "private" is visible only
// To the owner. precedence rules live in `@/lib/auth/policy`; these
// functions only resolve the store facts (per-KB role + shared access).

/** Can the user VIEW a document? Delegates to `decideDocAccess`.
 *  Pass the caller's workspaceId to enforce the tenant boundary. */
export function canViewDoc(
  kb: KnowledgeBase,
  doc: KbDocument,
  userId: string,
  callerWorkspaceId: string
): boolean {
  return decideDocAccess({
    actor: { id: userId, workspaceId: callerWorkspaceId },
    kb: { ownerId: kb.ownerId, workspaceId: kb.workspaceId },
    facts: getKbAccessFacts(kb.id, kb.name, userId),
    doc: { access: doc.access ?? null },
    mode: "view",
  });
}

/** Can the user EDIT a document? Delegates to `decideDocAccess`
 *  (owner always; private docs owner-only; a doc-level "edit" grants edit;
 *  Otherwise inherits KB-level edit). pass the caller's workspaceId. */
export function canEditDoc(
  kb: KnowledgeBase,
  doc: KbDocument,
  userId: string,
  callerWorkspaceId: string
): boolean {
  return decideDocAccess({
    actor: { id: userId, workspaceId: callerWorkspaceId },
    kb: { ownerId: kb.ownerId, workspaceId: kb.workspaceId },
    facts: getKbAccessFacts(kb.id, kb.name, userId),
    doc: { access: doc.access ?? null },
    mode: "edit",
  });
}

export type DocSaveResult =
  | { ok: true; doc: KbDocument }
  | { ok: false; code: "not_found" | "conflict"; currentVersion?: number };

/**
 * Save an edited body with optimistic concurrency.
 *
 * `baseVersion` is the version the client last saw; a mismatch means another
 * member saved in between, so we return a conflict instead of overwriting.
 * The new content is broadcast as `doc_updated`; re-chunking/re-embedding is
 * queued by the API route (same pipeline as reindex).
 */
export function saveDocumentContent(
  docId: string,
  content: string,
  actor: string,
  baseVersion?: number,
  opts?: { silent?: boolean }
): DocSaveResult {
  seedKbStore();
  const store = getKbStore();
  const doc = store.docs.get(docId);
  if (!doc) return { ok: false, code: "not_found" };
  const current = doc.version ?? 1;
  if (baseVersion !== undefined && baseVersion !== current) {
    return { ok: false, code: "conflict", currentVersion: current };
  }
  doc.content = content.slice(0, MAX_DOC_CONTENT);
  doc.version = current + 1;
  doc.editedBy = actor;
  doc.updatedAt = Date.now();
  // Collab snapshots pass silent: the Yjs `doc_yjs` events already told clients
  // about the edit, and a `doc_updated` frame would pop the "reload" banner on
  // the editor that made the change.
  commitDoc(
    doc,
    opts?.silent
      ? undefined
      : {
          type: "doc_updated",
          kbId: doc.kbId,
          docId,
          name: doc.name,
          version: doc.version,
          editedBy: actor,
          updatedAt: doc.updatedAt,
        }
  );
  return { ok: true, doc };
}

/** Set a document's access override. `undefined` clears it (inherit). */
export function setDocumentAccess(docId: string, access: DocAccess | null): KbDocument | undefined {
  seedKbStore();
  const store = getKbStore();
  const doc = store.docs.get(docId);
  if (!doc) return undefined;
  if (access === null) delete doc.access;
  else doc.access = access;
  commitDoc(doc, { type: "doc_access", kbId: doc.kbId, docId, access: doc.access ?? null });
  return doc;
}

export function addDocument(input: {
  kbId: string;
  name: string;
  size: number;
  url?: string;
  content?: string;
  /** Skip the auto-enqueue so the caller can persist the file to disk
   *  FIRST (avoiding a parse race), then enqueue doc-process explicitly. */
  skipEnqueue?: boolean;
}): KbDocument {
  seedKbStore();
  const store = getKbStore();
  const kb = store.kbs.get(input.kbId);
  const type = input.url ? "web" : docTypeFromName(input.name);
  const doc: KbDocument = {
    id: uid("doc"),
    kbId: input.kbId,
    name: input.name,
    type,
    size: input.size,
    status: "queued",
    progress: 0,
    chunks: 0,
    url: input.url,
    content: input.content,
    uploadedAt: Date.now(),
  };
  // Broadcast the new document (without its extracted content).
  commitDoc(doc, {
    type: "docs",
    kbId: input.kbId,
    doc: { id: doc.id, kbId: doc.kbId, name: doc.name, type: doc.type, size: doc.size, status: doc.status, progress: doc.progress, uploadedAt: doc.uploadedAt },
  });
  if (kb) {
    kb.updatedAt = Date.now();
    store.kbs.set(kb.id, kb);
  }
  if (!input.skipEnqueue) startProcessing(doc.id);
  return doc;
}

/**
 * 重投未完成的文档（queued / parsing / vectorizing）。
 *
 * 场景：进程重启、部署滚动、种子文档以 queued 落库（无向量）——这些文档
 * 没有人继续处理就会永远停在半途。队列按 `doc-process-<docId>` 去重，
 * 与正在跑的 worker 不会产生重复任务，因此可以安全地在每次水合后调用。
 */
export function resumePendingDocs(): number {
  seedKbStore();
  const store = getKbStore();
  let n = 0;
  for (const doc of store.docs.values()) {
    if (doc.status === "queued" || doc.status === "parsing" || doc.status === "vectorizing") {
      startProcessing(doc.id);
      n += 1;
    }
  }
  if (n > 0) log.info(`[kb] resume ${n} pending document(s) after hydration`);
  return n;
}

/**
 * 重建索引前置：把文档复位为 queued 并清空进度/切片数。
 *
 * 适用场景：向量库故障期间上传的文档正文已入库、但切片没写进向量表
 * （例如 pgvector 扩展缺失导致 indexDocument 抛错），修好基础设施后
 * 不必重新上传，跑一次 doc-process 即可重新切片 + 重嵌入。
 * 索引器本身会先 clearDoc 再写入，所以重复执行是幂等的。
 */
export function resetDocForReindex(docId: string): KbDocument | null {
  return resetDocsForReindex([docId])[0] ?? null;
}

/**
 * 批量复位（整库重建用）：内存改动一次完成，DB 走 `persistDocs` 单事务写，
 * 避免 N 次往返与「写了一半」的中间态。
 */
export function resetDocsForReindex(docIds: string[]): KbDocument[] {
  seedKbStore();
  const store = getKbStore();
  const docs: KbDocument[] = [];
  for (const docId of docIds) {
    const doc = store.docs.get(docId);
    if (!doc) continue;
    doc.status = "queued";
    doc.progress = 0;
    doc.chunks = 0;
    doc.error = undefined;
    // 重建会重写向量（入口处已清空向量与空间记录），旧标记先清掉；
    // 处理完成时按实际结果重新置位。
    doc.vectorMissing = false;
    store.docs.set(docId, doc);
    docs.push(doc);
    publish(`kb:${doc.kbId}`, {
      type: "doc_status",
      kbId: doc.kbId,
      docId,
      status: doc.status,
      progress: doc.progress,
    });
  }
  if (docs.length > 0) void persistDocs(docs);
  return docs;
}
