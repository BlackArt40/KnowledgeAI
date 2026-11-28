// 集成（聊天机器人 / Notion / Confluence 同步）的请求体契约。
import { z } from "zod";

const BotPlatformEnum = z.enum(["slack", "feishu", "dingtalk", "test"], "platform 非法");

/** POST /api/integrations/bot */
export const CreateBotRequest = z.object({
  name: z.string().optional(),
  platform: BotPlatformEnum,
  kbId: z.string("kbId 必填").min(1, "kbId 必填"),
});
export type CreateBotInput = z.infer<typeof CreateBotRequest>;

/** PATCH /api/integrations/bot/[id] */
export const UpdateBotRequest = z.object({
  name: z.string().optional(),
  active: z.boolean().optional(),
});
export type UpdateBotInput = z.infer<typeof UpdateBotRequest>;

/**
 * POST /api/integrations/bot/m/[token] —— Slack / 飞书 / 钉钉 的平台回调体，
 * 形状由平台决定，保持不透明（原样交给 adapter 解析）。
 */
export const BotMessageRequest = z.unknown();

/** POST /api/integrations/sync/notion */
export const NotionSyncRequest = z.object({
  kbId: z.string().optional(),
  databaseId: z.string("databaseId 不能为空").trim().min(1, "databaseId 不能为空"),
  token: z.string().optional(),
});
export type NotionSyncInput = z.infer<typeof NotionSyncRequest>;

/** POST /api/integrations/sync/confluence */
export const ConfluenceSyncRequest = z.object({
  kbId: z.string().optional(),
  spaceKey: z.string("spaceKey 不能为空").trim().min(1, "spaceKey 不能为空"),
});
export type ConfluenceSyncInput = z.infer<typeof ConfluenceSyncRequest>;
