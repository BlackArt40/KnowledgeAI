// 会话 / 消息反馈 / 问答的请求体契约。
import { z } from "zod";
import { nonBlank } from "./fields";

/** POST /api/chat —— SSE 问答（src/lib/chat/ask.ts 消费） */
export const AskRequest = z.object({
  kbId: z.string("kbId 与 query 必填").min(1, "kbId 与 query 必填").describe("知识库 ID"),
  query: nonBlank("kbId 与 query 必填").describe("问题"),
  conversationId: z.string().optional().describe("续接会话 ID（可选）"),
  webSearch: z.boolean().optional().describe("开启联网搜索（默认 false）"),
  temperature: z.number().min(0).max(2).optional().describe("采样温度"),
  topK: z.number().min(1).optional().describe("检索条数（服务端夹取到 1..20）"),
  regenerate: z.boolean().optional().describe("重新生成上一条回答"),
  images: z
    .array(z.object({ mime: z.string(), data: z.string() }))
    .optional()
    .describe("多模态图片（base64 data URL 的 data 部分，最多 4 张）"),
});
export type AskInput = z.infer<typeof AskRequest>;

/** POST /api/chat/conversations */
export const CreateConversationRequest = z.object({
  kbId: z.string("kbId 必填").min(1, "kbId 必填"),
  title: z.string().optional(),
});
export type CreateConversationInput = z.infer<typeof CreateConversationRequest>;

/** PATCH /api/chat/conversations/[id] */
export const UpdateConversationRequest = z.object({
  shared: z.boolean().optional(),
  archived: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
});
export type UpdateConversationInput = z.infer<typeof UpdateConversationRequest>;

/** POST /api/chat/conversations/[id]/messages/[mid]/feedback */
export const MessageFeedbackRequest = z.object({
  value: z.union([z.enum(["up", "down"]), z.null()], "value 必填（up / down / null 清除）"),
  note: z.string().optional(),
});
export type MessageFeedbackInput = z.infer<typeof MessageFeedbackRequest>;
