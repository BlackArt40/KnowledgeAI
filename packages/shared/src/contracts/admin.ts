// 管理端 / 模型配置 / 通知 / 前端错误上报的请求体契约。
import { z } from "zod";

/** PATCH /api/admin/config —— 只允许 SystemConfig 的字段，provider 派生字段由服务端填充 */
export const SystemConfigRequest = z.object({
  defaultModel: z.string().optional(),
  embeddingModel: z.string().optional(),
  rateLimitPerMin: z.number().optional(),
  maxUploadMb: z.number().optional(),
  maintenanceMode: z.boolean().optional(),
  allowSignup: z.boolean().optional(),
  required2FARoles: z.array(z.string()).optional(),
});
export type SystemConfigInput = z.infer<typeof SystemConfigRequest>;

/** PATCH /api/admin/users/[id] */
export const UserStatusRequest = z.object({
  status: z.enum(["active", "banned"], "status 必填"),
});
export type UserStatusInput = z.infer<typeof UserStatusRequest>;

/** POST /api/api-keys */
export const CreateApiKeyRequest = z.object({
  name: z.string("名称不能为空").trim().min(1, "名称不能为空"),
  scopes: z.array(z.string()).optional(),
});
export type CreateApiKeyInput = z.infer<typeof CreateApiKeyRequest>;

/** PATCH /api/api-keys/[id] */
export const ApiKeyStatusRequest = z.object({
  status: z.enum(["active", "disabled"], "status 必填"),
});
export type ApiKeyStatusInput = z.infer<typeof ApiKeyStatusRequest>;

/** POST /api/models */
export const CreateModelRequest = z.object({
  name: z.string().optional(),
  provider: z
    .enum(["openai", "deepseek", "ollama", "siliconflow", "moonshot", "custom"], "provider 非法")
    .optional(),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  chatModel: z.string().optional(),
  embeddingModel: z.string().optional(),
});
export type CreateModelInput = z.infer<typeof CreateModelRequest>;

/** PATCH /api/models/[id] —— 部分更新，未知键原样交给 store（looseObject 保留索引签名） */
export const UpdateModelRequest = z.looseObject({
  baseUrl: z.string().optional(),
});
export type UpdateModelInput = z.infer<typeof UpdateModelRequest>;

/** POST /api/models/fetch-list */
export const FetchModelListRequest = z.object({
  apiKey: z.string().optional(),
  baseUrl: z.string("Base URL 不能为空").trim().min(1, "Base URL 不能为空"),
});
export type FetchModelListInput = z.infer<typeof FetchModelListRequest>;

/** POST /api/models/test —— 传 id 走已保存配置，否则要求 baseUrl + chatModel */
export const TestModelRequest = z.object({
  id: z.string().optional(),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  chatModel: z.string().optional(),
});
export type TestModelInput = z.infer<typeof TestModelRequest>;

/** PATCH /api/notifications/preferences */
export const NotificationPrefsRequest = z.object({
  emailDigest: z.boolean().optional(),
  kbReady: z.boolean().optional(),
  agentDone: z.boolean().optional(),
  securityAlert: z.boolean().optional(),
  teamActivity: z.boolean().optional(),
});
export type NotificationPrefsInput = z.infer<typeof NotificationPrefsRequest>;

/** POST /api/notifications */
export const NotificationActionRequest = z.object({
  action: z.enum(["markAllRead"], "未知操作"),
});
export type NotificationActionInput = z.infer<typeof NotificationActionRequest>;

/** POST /api/obs/report —— 前端错误上报 */
export const ReportErrorRequest = z.object({
  message: z.string("message 必填").trim().min(1, "message 必填"),
  stack: z.string().optional(),
  source: z.string().optional(),
  url: z.string().optional(),
  tags: z.record(z.string(), z.string()).optional(),
});
export type ReportErrorInput = z.infer<typeof ReportErrorRequest>;
