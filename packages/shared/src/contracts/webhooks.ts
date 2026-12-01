// Webhook 订阅的请求体契约。
import { z } from "zod";

const WebhookEventEnum = z.enum(["kb.ready", "agent.completed", "usage.alert"], "events 非法");

/** POST /api/webhooks */
export const CreateWebhookRequest = z.object({
  name: z.string().optional().describe("订阅名称"),
  url: z.string("Webhook 地址必须是 http/https URL").min(1, "Webhook 地址必须是 http/https URL").describe("接收端 HTTPS 地址"),
  secret: z.string().optional().describe("签名密钥（不填则无签名）"),
  events: z
    .array(WebhookEventEnum, "events 必须是非空数组")
    .min(1, "events 必须是非空数组")
    .describe("订阅事件"),
});
export type CreateWebhookInput = z.infer<typeof CreateWebhookRequest>;

/** PATCH /api/webhooks/[id] */
export const UpdateWebhookRequest = z.object({
  name: z.string().optional().describe("订阅名称"),
  url: z.string().optional().describe("接收端 HTTPS 地址"),
  secret: z.string().optional().describe("签名密钥"),
  events: z.array(WebhookEventEnum).min(1, "events 非法").optional().describe("订阅事件"),
  active: z.boolean().optional().describe("启用状态"),
});
export type UpdateWebhookInput = z.infer<typeof UpdateWebhookRequest>;
