// 聊天 API（V4，契约与 /api/chat* 冻结一致）。SSE 流式（POST /api/chat 与
// 共享会话事件流）在视图内用 @kai/shared/sse 的 consumeSseStream 消费——事件名
// sources/token/done 冻结，勿在此层重命名。
// P2-4：响应 DTO 由 @kai/shared/contracts/responses 的 zod schema 推断并校验。
import type { UpdateConversationInput, MessageFeedbackInput } from "@kai/shared/contracts/chat";
import {
  ConversationsResponseSchema,
  SharedConversationsResponseSchema,
  ConversationDetailResponseSchema,
} from "@kai/shared/contracts/responses";
import type { Citation, ConvLite, SharedConv, ConvMessage } from "@kai/shared/contracts/responses";
import { request } from "./client";

export type { Citation, ConvLite, SharedConv, ConvMessage };

/** GET /api/chat/conversations?kbId=&archived=1（归档视图需显式传 archived）。 */
export async function fetchConversations(kbId: string, archived?: boolean): Promise<ConvLite[]> {
  const d = ConversationsResponseSchema.parse(
    await request(`/api/chat/conversations?kbId=${encodeURIComponent(kbId)}${archived ? "&archived=1" : ""}`)
  );
  return d.conversations ?? [];
}

/** GET /api/chat/conversations/shared —— 团队共享会话（跨知识库）。 */
export async function fetchSharedConversations(): Promise<SharedConv[]> {
  const d = SharedConversationsResponseSchema.parse(
    await request("/api/chat/conversations/shared")
  );
  return d.conversations ?? [];
}

/** GET /api/chat/conversations/[id] —— 历史消息（服务端 id 直接作为 serverId）。 */
export async function fetchConversation(id: string): Promise<ConvMessage[]> {
  const d = ConversationDetailResponseSchema.parse(
    await request(`/api/chat/conversations/${encodeURIComponent(id)}`)
  );
  return d.conversation?.messages ?? [];
}

export function deleteConversation(id: string): Promise<unknown> {
  return request(`/api/chat/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** PATCH 归档（archived）/ 标签（tags）/ 共享（shared）。 */
export function patchConversation(id: string, body: UpdateConversationInput): Promise<unknown> {
  return request(`/api/chat/conversations/${encodeURIComponent(id)}`, { method: "PATCH", body });
}

/** POST 消息反馈。目标必须是服务端消息 id（done 事件的 messageId）；
 *  再次点击同值传 null = 撤销。 */
export function submitFeedback(
  convId: string,
  messageId: string,
  value: "up" | "down" | null,
  note?: string
): Promise<unknown> {
  const body: MessageFeedbackInput = { value, ...(note ? { note } : {}) };
  return request(
    `/api/chat/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(messageId)}/feedback`,
    { method: "POST", body }
  );
}
