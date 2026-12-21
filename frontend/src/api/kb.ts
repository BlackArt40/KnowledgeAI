// 知识库 API（V3，契约与 /api/knowledge-base* 冻结一致）。
// P2-4：响应 DTO 由 packages/shared/src/contracts/responses.ts 的 zod schema
// 统一推断并在 API 边界 parse（不再手写带 [key:string]:unknown 的接口）。
import type { z } from "zod";
import type {
  CreateKbInput,
  UpdateKbInput,
  SetDocAccessInput,
  SaveDocContentInput,
  CollabUpdateInput,
  KbShareRequest,
} from "@kai/shared/contracts/kb";
import {
  KbListResponseSchema,
  KbCreateResponseSchema,
  KbDetailResponseSchema,
  KbDocUploadResponseSchema,
  KbDocSaveResponseSchema,
  KbDocReindexResponseSchema,
  KbReindexResponseSchema,
  ShareLinkResponseSchema,
  KbGraphResponseSchema,
  KbRecommendationsResponseSchema,
} from "@kai/shared/contracts/responses";
import type { Kb, KbListItem, KbDoc, GraphNode, GraphEdge, ShareLink } from "@kai/shared/contracts/responses";
import { request } from "./client";

// Re-export inferred response DTOs for existing component/view imports.
export type {
  KbStats,
  Kb,
  KbListItem,
  KbDoc,
  KbDetail,
  ShareLink,
  GraphNode,
  GraphEdge,
  KbRecommendation,
} from "@kai/shared/contracts/responses";

/** P3 Phase 2: Yjs bootstrap (full update + state vector) for collab editing. */
export function fetchCollabState(
  kbId: string,
  docId: string
): Promise<{ update: string; vector: string; version: number }> {
  return request(
    `/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/collab`
  );
}

/** P3 Phase 2: submit one Yjs update to the authoritative document state. */
export function postCollabUpdate(
  kbId: string,
  docId: string,
  update: string
): Promise<{ ok: boolean; version: number }> {
  const body: CollabUpdateInput = { update };
  return request(
    `/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/collab`,
    { method: "POST", body }
  );
}

/** P3: save an edited body. A stale baseVersion → ApiError 409 version_conflict. */
export async function saveDocContent(
  kbId: string,
  docId: string,
  content: string,
  baseVersion: number
): Promise<{ doc: KbDoc; queued?: boolean; warning?: string }> {
  const body: SaveDocContentInput = { content, baseVersion };
  return KbDocSaveResponseSchema.parse(
    await request(`/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/content`, {
      method: "PUT",
      body,
    })
  );
}

export async function fetchKbs(): Promise<KbListItem[]> {
  const d = KbListResponseSchema.parse(await request("/api/knowledge-base"));
  return d.kbs ?? [];
}

export async function createKb(body: CreateKbInput): Promise<Kb> {
  return KbCreateResponseSchema.parse(await request("/api/knowledge-base", { method: "POST", body })).kb;
}

export async function fetchKbDetail(id: string) {
  return KbDetailResponseSchema.parse(await request(`/api/knowledge-base/${encodeURIComponent(id)}`));
}

export function patchKb(id: string, body: UpdateKbInput): Promise<unknown> {
  return request(`/api/knowledge-base/${encodeURIComponent(id)}`, { method: "PATCH", body });
}

export function deleteKb(id: string): Promise<unknown> {
  return request(`/api/knowledge-base/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** multipart 上传（字段名 files）→ { docs, errors }，201 = 已入队解析。 */
export async function uploadDocs(
  id: string,
  files: File[]
): Promise<{ docs: KbDoc[]; errors: string[] }> {
  const fd = new FormData();
  for (const f of files) fd.append("files", f);
  const d = KbDocUploadResponseSchema.parse(
    await request(`/api/knowledge-base/${encodeURIComponent(id)}/upload`, {
      method: "POST",
      body: fd,
    })
  );
  return { docs: d.docs, errors: d.errors ?? [] };
}

export function deleteDoc(kbId: string, docId: string): Promise<unknown> {
  return request(`/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}`, {
    method: "DELETE",
  });
}

/** 重建单篇文档索引（正文已在库里，仅重跑切片 + 嵌入）。 */
export async function reindexDoc(kbId: string, docId: string): Promise<{ doc?: KbDoc; queued?: boolean }> {
  return KbDocReindexResponseSchema.parse(
    await request(
      `/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/reindex`,
      { method: "POST" }
    )
  );
}

/** 整库重建索引：逐篇复位并入队，返回 queued/skipped/failed。 */
export async function reindexKb(kbId: string): Promise<{ queued: number; skipped: number; failed: number; total: number }> {
  return KbReindexResponseSchema.parse(
    await request(`/api/knowledge-base/${encodeURIComponent(kbId)}/reindex`, { method: "POST" })
  );
}

export function patchDoc(kbId: string, docId: string, body: SetDocAccessInput): Promise<unknown> {
  return request(`/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}`, {
    method: "PATCH",
    body,
  });
}

// ── 共享与分发：知识库 / 文档的公开分享链接 ────────────────────────────
// 契约：GET/POST/DELETE /api/knowledge-base/[id]/share（库级）
//       GET/POST/DELETE /api/knowledge-base/[id]/documents/[docId]/share（文档级）
// 响应里不含 passwordHash（服务端已脱敏），expiresAt/maxViews 缺省 = 永久/不限。
/** 分享链接请求体：直接取 /api/knowledge-base/[id]/share 的契约输入类型。 */
export type ShareInput = z.input<typeof KbShareRequest>;

const sharePath = (kbId: string, docId?: string) =>
  `/api/knowledge-base/${encodeURIComponent(kbId)}${
    docId ? `/documents/${encodeURIComponent(docId)}` : ""
  }/share`;

/** 库级分享链接（无链接返回 null）。 */
export async function fetchKbShare(kbId: string): Promise<ShareLink | null> {
  const d = ShareLinkResponseSchema.parse(await request(sharePath(kbId)));
  return d.share;
}

export async function createKbShare(kbId: string, body: ShareInput): Promise<ShareLink | null> {
  const d = ShareLinkResponseSchema.parse(await request(sharePath(kbId), { method: "POST", body }));
  return d.share;
}

export function revokeKbShare(kbId: string): Promise<unknown> {
  return request(sharePath(kbId), { method: "DELETE" });
}

/** 文档级分享链接（无链接返回 null）。 */
export async function fetchDocShare(kbId: string, docId: string): Promise<ShareLink | null> {
  const d = ShareLinkResponseSchema.parse(await request(sharePath(kbId, docId)));
  return d.share;
}

export async function createDocShare(
  kbId: string,
  docId: string,
  body: ShareInput
): Promise<ShareLink | null> {
  const d = ShareLinkResponseSchema.parse(await request(sharePath(kbId, docId), { method: "POST", body }));
  return d.share;
}

export function revokeDocShare(kbId: string, docId: string): Promise<unknown> {
  return request(sharePath(kbId, docId), { method: "DELETE" });
}

export async function fetchGraph(kbId: string): Promise<{ kb: { id: string; name: string }; nodes: GraphNode[]; edges: GraphEdge[] }> {
  return KbGraphResponseSchema.parse(await request(`/api/knowledge-base/${encodeURIComponent(kbId)}/graph`));
}

/** 相关知识库推荐（2-gram 重叠打分，服务端按 workspace 隔离）。 */
export async function fetchKbRecommendations(q: string, excludeKbId?: string) {
  const qs = new URLSearchParams({ q });
  if (excludeKbId) qs.set("excludeKbId", excludeKbId);
  const d = KbRecommendationsResponseSchema.parse(
    await request(`/api/knowledge-base/recommend?${qs.toString()}`)
  );
  return d.recommendations ?? [];
}
