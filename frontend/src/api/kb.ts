// 知识库 API（V3，契约与 /api/knowledge-base* 冻结一致）。
import type { z } from "zod";
import type {
  CreateKbInput,
  UpdateKbInput,
  SetDocAccessInput,
  SaveDocContentInput,
  CollabUpdateInput,
  KbShareRequest,
} from "@kai/shared/contracts/kb";
import { request } from "./client";

export interface KbStats {
  total: number;
  ready: number;
  processing: number;
  chunks: number;
  size?: number;
}

export interface Kb {
  id: string;
  name: string;
  desc: string;
  color?: string;
  initial?: string;
  ownerId: string;
  workspaceId?: string;
  createdAt: number;
  [key: string]: unknown;
}

export interface KbListItem extends Kb {
  shared: boolean;
  ownerName: string;
  stats: KbStats;
}

export interface KbDoc {
  id: string;
  name: string;
  type: string;
  status: string;
  chunks: number;
  size: number;
  uploadedAt: number;
  error?: string;
  access?: string | null;
  /** P3: body content (present in the KB detail payload) + OCC counter. */
  content?: string;
  version?: number;
  editedBy?: string;
  updatedAt?: number;
  /** 2026-11-28: 向量缺失——正文/关键词索引在，但向量没写进索引（检索退化为
   *  纯关键词），文档表据此展示「向量缺失」徽标并引导重建索引。 */
  vectorMissing?: boolean;
  [key: string]: unknown;
}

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
export function saveDocContent(
  kbId: string,
  docId: string,
  content: string,
  baseVersion: number
): Promise<{ doc: KbDoc; queued: boolean; warning?: string }> {
  const body: SaveDocContentInput = { content, baseVersion };
  return request(`/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/content`, {
    method: "PUT",
    body,
  });
}

export async function fetchKbs(): Promise<KbListItem[]> {
  const d = await request<{ kbs?: KbListItem[] }>("/api/knowledge-base");
  return d?.kbs ?? [];
}

export async function createKb(body: CreateKbInput): Promise<Kb> {
  const d = await request<{ kb: Kb }>("/api/knowledge-base", { method: "POST", body });
  return d.kb;
}

export interface KbDetail {
  kb: Kb;
  docs: KbDoc[];
  stats: KbStats;
  /** 共享与分发：仅编辑者可见分享入口（/api/knowledge-base/[id] 恒定返回）。 */
  permissions: { canEdit: boolean };
}

export async function fetchKbDetail(id: string): Promise<KbDetail> {
  return request<KbDetail>(`/api/knowledge-base/${encodeURIComponent(id)}`);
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
  return request(`/api/knowledge-base/${encodeURIComponent(id)}/upload`, {
    method: "POST",
    body: fd,
  });
}

export function deleteDoc(kbId: string, docId: string): Promise<unknown> {
  return request(`/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}`, {
    method: "DELETE",
  });
}

/** 重建单篇文档索引（正文已在库里，仅重跑切片 + 嵌入）。 */
export function reindexDoc(kbId: string, docId: string): Promise<{ doc?: KbDoc; queued?: boolean }> {
  return request(
    `/api/knowledge-base/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/reindex`,
    { method: "POST" }
  );
}

/** 整库重建索引：逐篇复位并入队，返回 queued/skipped/failed。 */
export function reindexKb(kbId: string): Promise<{ queued: number; skipped: number; failed: number; total: number }> {
  return request(`/api/knowledge-base/${encodeURIComponent(kbId)}/reindex`, { method: "POST" });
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
export interface ShareLink {
  token: string;
  expiresAt: number | null;
  maxViews: number | null;
  views: number;
}

/** 分享链接请求体：直接取 /api/knowledge-base/[id]/share 的契约输入类型。 */
export type ShareInput = z.input<typeof KbShareRequest>;

interface ShareLinkResponse {
  share?: (Omit<ShareLink, "expiresAt" | "maxViews"> & {
    expiresAt?: number | null;
    maxViews?: number | null;
  }) | null;
}

function normalizeShare(raw: ShareLinkResponse["share"]): ShareLink | null {
  if (!raw?.token) return null;
  return {
    token: raw.token,
    expiresAt: raw.expiresAt ?? null,
    maxViews: raw.maxViews ?? null,
    views: raw.views ?? 0,
  };
}

const sharePath = (kbId: string, docId?: string) =>
  `/api/knowledge-base/${encodeURIComponent(kbId)}${
    docId ? `/documents/${encodeURIComponent(docId)}` : ""
  }/share`;

/** 库级分享链接（无链接返回 null）。 */
export async function fetchKbShare(kbId: string): Promise<ShareLink | null> {
  const d = await request<ShareLinkResponse>(sharePath(kbId));
  return normalizeShare(d?.share);
}

export async function createKbShare(kbId: string, body: ShareInput): Promise<ShareLink | null> {
  const d = await request<ShareLinkResponse>(sharePath(kbId), { method: "POST", body });
  return normalizeShare(d?.share);
}

export function revokeKbShare(kbId: string): Promise<unknown> {
  return request(sharePath(kbId), { method: "DELETE" });
}

/** 文档级分享链接（无链接返回 null）。 */
export async function fetchDocShare(kbId: string, docId: string): Promise<ShareLink | null> {
  const d = await request<ShareLinkResponse>(sharePath(kbId, docId));
  return normalizeShare(d?.share);
}

export async function createDocShare(
  kbId: string,
  docId: string,
  body: ShareInput
): Promise<ShareLink | null> {
  const d = await request<ShareLinkResponse>(sharePath(kbId, docId), { method: "POST", body });
  return normalizeShare(d?.share);
}

export function revokeDocShare(kbId: string, docId: string): Promise<unknown> {
  return request(sharePath(kbId, docId), { method: "DELETE" });
}

export interface GraphNode {
  id: string;
  label: string;
  type: string;
  mentions: number;
  docCount: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: string;
  weight: number;
}

export async function fetchGraph(kbId: string): Promise<{ kb: { id: string; name: string }; nodes: GraphNode[]; edges: GraphEdge[] }> {
  return request(`/api/knowledge-base/${encodeURIComponent(kbId)}/graph`);
}

export interface KbRecommendation {
  id: string;
  name: string;
  desc: string;
  matched: string[];
}

/** 相关知识库推荐（2-gram 重叠打分，服务端按 workspace 隔离）。 */
export async function fetchKbRecommendations(q: string, excludeKbId?: string): Promise<KbRecommendation[]> {
  const qs = new URLSearchParams({ q });
  if (excludeKbId) qs.set("excludeKbId", excludeKbId);
  const d = await request<{ recommendations?: KbRecommendation[] }>(
    `/api/knowledge-base/recommend?${qs.toString()}`
  );
  return d?.recommendations ?? [];
}
