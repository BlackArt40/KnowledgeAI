// 核心域响应 DTO 的 zod 单源（P2-4）：kb / chat / agent。
//
// 请求体契约在同目录的 kb.ts / chat.ts / agent.ts；本文件补响应侧 schema，
// 前端 `frontend/src/api/{kb,chat,agent}.ts` 通过 `z.infer<typeof Schema>`
// 复用类型，并在 API 边界用 `.parse()` 做运行时校验（字段改名/后端漂移会在
// 开发与测试期直接暴露，而不是静默 undefined）。
import { z } from "zod";

// ─────────────────────────────────────────────────────────────────────────
// KB responses
// ─────────────────────────────────────────────────────────────────────────

export const KbSettingsSchema = z
  .object({
    chunkSize: z.number(),
    chunkOverlap: z.number(),
    embeddingModel: z.string(),
    topK: z.number(),
    graphRag: z.boolean().optional(),
  })
  .partial();

export const KbStatsSchema = z.object({
  total: z.number(),
  ready: z.number(),
  processing: z.number(),
  chunks: z.number(),
  size: z.number().optional(),
});
export type KbStats = z.infer<typeof KbStatsSchema>;

export const KbSchema = z.object({
  id: z.string(),
  name: z.string(),
  desc: z.string(),
  color: z.string().optional(),
  initial: z.string().optional(),
  ownerId: z.string(),
  workspaceId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number().optional(),
  settings: KbSettingsSchema.optional(),
  version: z.number().optional(),
});
export type Kb = z.infer<typeof KbSchema>;

export const KbListItemSchema = KbSchema.extend({
  shared: z.boolean(),
  ownerName: z.string(),
  stats: KbStatsSchema,
});
export type KbListItem = z.infer<typeof KbListItemSchema>;

export const KbDocSchema = z.object({
  id: z.string(),
  kbId: z.string().optional(),
  name: z.string(),
  type: z.string(),
  status: z.string(),
  progress: z.number().optional(),
  chunks: z.number(),
  size: z.number(),
  uploadedAt: z.number(),
  url: z.string().optional(),
  content: z.string().optional(),
  error: z.string().optional(),
  access: z.string().nullable().optional(),
  version: z.number().optional(),
  editedBy: z.string().optional(),
  updatedAt: z.number().optional(),
  vectorMissing: z.boolean().optional(),
});
export type KbDoc = z.infer<typeof KbDocSchema>;

export const KbDetailSchema = z.object({
  kb: KbSchema,
  docs: z.array(KbDocSchema),
  stats: KbStatsSchema,
  permissions: z.object({ canEdit: z.boolean() }),
});
export type KbDetail = z.infer<typeof KbDetailSchema>;

export const KbListResponseSchema = z.object({ kbs: z.array(KbListItemSchema).optional() });
export const KbCreateResponseSchema = z.object({ kb: KbSchema });
export const KbDetailResponseSchema = KbDetailSchema;
export const KbDocUploadResponseSchema = z.object({
  docs: z.array(KbDocSchema),
  errors: z.array(z.string()).optional(),
});
export const KbDocSaveResponseSchema = z.object({
  doc: KbDocSchema,
  queued: z.boolean().optional(),
  warning: z.string().optional(),
});
export const KbDocReindexResponseSchema = z.object({
  doc: KbDocSchema.optional(),
  queued: z.boolean().optional(),
});
export const KbReindexResponseSchema = z.object({
  queued: z.number(),
  skipped: z.number(),
  failed: z.number(),
  total: z.number(),
});

export const ShareLinkWireSchema = z.object({
  token: z.string(),
  expiresAt: z.number().nullable().optional(),
  maxViews: z.number().nullable().optional(),
  views: z.number().optional(),
  kbId: z.string().optional(),
  docId: z.string().optional(),
  createdBy: z.string().optional(),
  createdAt: z.number().optional(),
});

/** Normalized share link returned by frontend api/kb.ts (`null` = no active link). */
export const ShareLinkResponseSchema = z
  .object({ share: ShareLinkWireSchema.nullable().optional() })
  .transform((d) => ({
    share: d.share?.token
      ? {
          token: d.share.token,
          expiresAt: d.share.expiresAt ?? null,
          maxViews: d.share.maxViews ?? null,
          views: d.share.views ?? 0,
        }
      : null,
  }));
export interface ShareLink {
  token: string;
  expiresAt: number | null;
  maxViews: number | null;
  views: number;
}

export const GraphNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.string(),
  mentions: z.number(),
  docCount: z.number(),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  type: z.string(),
  weight: z.number(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const KbGraphResponseSchema = z.object({
  kb: z.object({ id: z.string(), name: z.string() }),
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
});

export const KbRecommendationSchema = z.object({
  id: z.string(),
  name: z.string(),
  desc: z.string(),
  matched: z.array(z.string()),
});
export type KbRecommendation = z.infer<typeof KbRecommendationSchema>;
export const KbRecommendationsResponseSchema = z.object({
  recommendations: z.array(KbRecommendationSchema).optional(),
});

// ─────────────────────────────────────────────────────────────────────────
// Chat responses
// ─────────────────────────────────────────────────────────────────────────

export const CitationSchema = z.object({
  n: z.number(),
  docId: z.string(),
  docName: z.string(),
  chunkIndex: z.number(),
  snippet: z.string(),
  score: z.number(),
  url: z.string().optional(),
  sourceType: z.string().optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const ConvLiteSchema = z.object({
  id: z.string(),
  kbId: z.string().optional(),
  title: z.string(),
  updatedAt: z.number(),
  shared: z.boolean().optional(),
  archived: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
});
export type ConvLite = z.infer<typeof ConvLiteSchema>;

export const SharedConvSchema = z.object({
  id: z.string(),
  kbId: z.string().optional(),
  title: z.string(),
  updatedAt: z.number(),
  shared: z.boolean().optional(),
  ownerName: z.string(),
});
export type SharedConv = z.infer<typeof SharedConvSchema>;

export const ConvMessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  citations: z.array(CitationSchema).optional(),
  createdAt: z.number().optional(),
  feedback: z.enum(["up", "down"]).optional(),
  feedbackNote: z.string().optional(),
  feedbackAt: z.number().optional(),
  followUps: z.array(z.string()).optional(),
});
export type ConvMessage = z.infer<typeof ConvMessageSchema>;

export const ConversationsResponseSchema = z.object({
  conversations: z.array(ConvLiteSchema).optional(),
});
export const SharedConversationsResponseSchema = z.object({
  conversations: z.array(SharedConvSchema).optional(),
});
export const ConversationDetailResponseSchema = z.object({
  conversation: z
    .object({
      id: z.string(),
      messages: z.array(ConvMessageSchema).optional(),
    })
    .optional(),
});

// ─────────────────────────────────────────────────────────────────────────
// Agent responses (mirrors @kai/shared/agent/types; checked in contracts.test)
// ─────────────────────────────────────────────────────────────────────────

export const AgentRoleSchema = z.enum(["planner", "searcher", "analyzer", "writer"]);
export const StepStatusSchema = z.enum(["pending", "running", "done", "skipped"]);
export const TaskStatusSchema = z.enum(["queued", "running", "done", "failed"]);
export const OutputFormatSchema = z.enum(["report", "ppt", "mindmap"]);
export const NodeRunStatusSchema = z.enum(["pending", "running", "done", "skipped"]);

export const DagNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: AgentRoleSchema,
  status: NodeRunStatusSchema,
  enabled: z.boolean(),
  indegree: z.number(),
});
export const DagEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  conditional: z.boolean(),
});
export const AgentStepSchema = z.object({
  role: AgentRoleSchema,
  name: z.string(),
  status: StepStatusSchema,
  progress: z.number(),
  detail: z.string(),
  result: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});
export const AgentCitationSchema = z.object({
  n: z.number(),
  title: z.string(),
  source: z.string(),
  snippet: z.string(),
  score: z.number(),
});
export const ShareConfigSchema = z.object({
  enabled: z.boolean(),
  expiresAt: z.number().optional(),
  passwordHash: z.string().optional(),
  hasPassword: z.boolean().optional(),
  maxViews: z.number().optional(),
  views: z.number(),
});
export const ReportVersionSchema = z.object({
  id: z.string(),
  label: z.string(),
  content: z.string(),
  createdAt: z.number(),
  author: z.string().optional(),
});
export const AgentCommentSchema = z.object({
  id: z.string(),
  userId: z.string().optional(),
  userName: z.string(),
  text: z.string(),
  citeN: z.number().optional(),
  parentId: z.string().optional(),
  createdAt: z.number(),
});
export type AgentComment = z.infer<typeof AgentCommentSchema>;

export const AgentTaskSchema = z.object({
  id: z.string(),
  topic: z.string(),
  kbId: z.string().optional(),
  kbName: z.string().optional(),
  workspaceId: z.string(),
  outputFormat: OutputFormatSchema,
  agents: z.array(AgentRoleSchema),
  maxSteps: z.number(),
  status: TaskStatusSchema,
  steps: z.array(AgentStepSchema),
  report: z.string().optional(),
  citations: z.array(AgentCitationSchema),
  outline: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
  durationMs: z.number().optional(),
  userId: z.string().optional(),
  template: z.string().optional(),
  dagNodes: z.array(DagNodeSchema).optional(),
  dagEdges: z.array(DagEdgeSchema).optional(),
  parallelExecuted: z.boolean().optional(),
  branchTriggered: z.boolean().optional(),
  shareConfig: ShareConfigSchema.optional(),
  versions: z.array(ReportVersionSchema).optional(),
  comments: z.array(AgentCommentSchema).optional(),
  versionCount: z.number().optional(),
  commentCount: z.number().optional(),
});
export type AgentTaskResponse = z.infer<typeof AgentTaskSchema>;

export const AgentTasksResponseSchema = z.object({
  tasks: z.array(AgentTaskSchema).optional(),
});
export const AgentTaskResponseEnvelopeSchema = z.object({
  task: AgentTaskSchema.optional(),
});
export const AgentCommentsResponseSchema = z.object({
  comments: z.array(AgentCommentSchema).optional(),
});
export const AgentCommentResponseSchema = z.object({
  comment: AgentCommentSchema,
});
export const AgentShareResponseSchema = z.object({
  shareConfig: ShareConfigSchema.nullable().optional(),
});
