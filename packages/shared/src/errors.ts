// ---------------------------------------------------------------------------
// API 错误码目录
//
// 响应契约保持 `{ error: string, code?: string, ...extra }`：
//   - `error`：服务端可读兜底（中文具体原因；中文界面直接展示，也兼容既有客户端）
//   - `code`：稳定机器码（本目录）；前端 frontend/src/lib/error-text.ts 按当前
//     UI 语言映射到 `apiError.*` 文案，未登记 code 退回按 HTTP 状态兜底，再退
//     `apiError.generic` —— 英文界面不再直接展示服务端中文串。
//
// 新增错误码：本文件登记映射 + 在 zh-CN.json / en.json 的 `apiError` 命名空间
// 同时补齐两侧文案（smoke i18n 覆盖测试会检查 key 树与中英差异）。
// ---------------------------------------------------------------------------

/** 服务端错误码 → i18n key。新增入口统一在 src/lib/http/errors.ts 的 apiError()。 */
export const API_ERROR_I18N_KEYS = {
  // 通用（服务端 helper 使用；别的模块沿用的既有 code 也登记在这里）
  unauthorized: "apiError.unauthorized",
  forbidden: "apiError.forbidden",
  bad_request: "apiError.badRequest",
  not_found: "apiError.notFound",
  conflict: "apiError.conflict",
  invalid_body: "apiError.invalidBody",
  rate_limited: "apiError.rateLimited",
  payload_too_large: "apiError.payloadTooLarge",
  unsupported_media_type: "apiError.unsupportedMediaType",
  service_unavailable: "apiError.serviceUnavailable",
  upstream_error: "apiError.upstreamError",
  internal_error: "apiError.internalError",

  // 认证 / 账号
  invalid_credentials: "apiError.invalidCredentials",
  account_banned: "apiError.accountBanned",
  account_locked: "apiError.accountLocked",
  twofa_invalid: "apiError.twofaInvalid",
  registration_disabled: "apiError.registrationDisabled",

  // 分享链接（lib/kb/doc-share.ts、kb-share.ts、agent public）
  needPassword: "apiError.needPassword",
  expired: "apiError.expired",
  disabled: "apiError.disabled",
  exhausted: "apiError.exhausted",
  notFound: "apiError.notFound",

  // 团队 / 计费 / 协作
  seats_full: "apiError.seatsFull",
  version_conflict: "apiError.versionConflict",

  // 后台任务 / SSE 流（lib/agent/run-handler.ts、lib/queue/*）
  queue_busy: "apiError.queueBusy",
  queue_failed: "apiError.queueFailed",
  stream_timeout: "apiError.streamTimeout",

  // Chat / Agent SSE error 帧（lib/chat/errors.ts）
  upstream_quota: "apiError.upstreamQuota",
  upstream_auth: "apiError.upstreamAuth",
  upstream_timeout: "apiError.upstreamTimeout",
  empty_response: "apiError.emptyResponse",
  internal: "apiError.internal",
} as const;

/** 已知错误码（apiError() 的类型约束；既有小写/驼峰 code 也都在目录里）。 */
export type ApiErrorCode = keyof typeof API_ERROR_I18N_KEYS;

/** 统一错误响应的稳定字段；路由附加的 extra 字段在此基础上展开。 */
export interface ApiErrorPayload {
  error: string;
  code: ApiErrorCode;
}

/** 运行时收窄网络/第三方返回的未知 code，避免未登记字符串进入 i18n 目录索引。 */
export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(API_ERROR_I18N_KEYS, value);
}

/** 无 code / code 未登记时按 HTTP 状态兜底。 */
export const API_ERROR_STATUS_KEYS: Readonly<Record<number, string>> = {
  400: "apiError.invalidBody",
  401: "apiError.unauthorized",
  403: "apiError.forbidden",
  404: "apiError.notFound",
  409: "apiError.conflict",
  410: "apiError.expired",
  413: "apiError.payloadTooLarge",
  415: "apiError.unsupportedMediaType",
  429: "apiError.rateLimited",
  500: "apiError.internalError",
  502: "apiError.upstreamError",
  503: "apiError.serviceUnavailable",
  504: "apiError.upstreamError",
};

/** 通用兜底 key（任何 code/status 都未命中时）。 */
export const API_ERROR_GENERIC_KEY = "apiError.generic";
