export type DocStatus =
  | "queued"
  | "parsing"
  | "chunking"
  | "vectorizing"
  | "ready"
  | "failed";

export type DocType = "pdf" | "word" | "markdown" | "text" | "web" | "csv" | "image" | "subtitle" | "other";

import type { DocAccess } from "@/lib/team/types";

export interface KbDocument {
  id: string;
  kbId: string;
  name: string;
  type: DocType;
  size: number; // bytes; -1 for web links
  status: DocStatus;
  progress: number; // 0-100
  chunks: number;
  url?: string; // for web links
  content?: string; // extracted text for indexing
  uploadedAt: number;
  error?: string;
  /** Document-level access override. Undefined = inherit KB access.
   *  Chain: doc.access (view/edit/private) -> KB access -> default by name. */
  access?: DocAccess;
  /** Optimistic-concurrency counter for in-app body edits (default 1). */
  version?: number;
  /** Display name of the last body editor. */
  editedBy?: string;
  /** Last body-edit timestamp (ms); uploadedAt stays the upload time. */
  updatedAt?: number;
  /** 向量缺失。正文与 BM25 索引已在，但向量写入被跳过（跨
   *  embedding 空间 / 向量后端故障），检索退化为纯关键词；重建索引后清除。 */
  vectorMissing?: boolean;
}

export interface KbSettings {
  chunkSize: number; // tokens per chunk
  chunkOverlap: number; // overlap tokens
  embeddingModel: string;
  topK: number; // retrieval count
  /** GraphRAG re-ranking + graph indexing (opt-in; default false when absent). */
  graphRag?: boolean;
  /** 系统维护（非用户可 PATCH）：首次写入向量时记录的 embedding 空间标识，
   *  随 KnowledgeBase.settings JSON 落库，重启后用于拦截跨向量空间写入。 */
  embeddingSpace?: { dim: number; model: string; at: number };
}

export interface KnowledgeBase {
  id: string;
  name: string;
  desc: string;
  // 历史列：旧行存的是 Tailwind 类片段（如 "from-indigo-500/15"）且从水合起就不可用；
  // 服务端只写合法 CSS 颜色字面量或空串，前端 kb-color.ts 对空/非法值回退哈希调色板。
  color: string;
  initial: string;
  ownerId: string; // per-user isolation: which user owns this KB
  createdAt: number;
  updatedAt: number;
  settings: KbSettings;
  /** Optimistic-concurrency version - bumped on every settings update.
   *  PATCH with a stale baseVersion gets a 409 instead of overwriting. */
  version: number;
  /** The workspace (tenant) this KB belongs to. */
  workspaceId: string;
}

export const STATUS_LABEL: Record<DocStatus, string> = {
  queued: "排队中",
  parsing: "解析中",
  chunking: "切片中",
  vectorizing: "向量化中",
  ready: "就绪",
  failed: "失败",
};
