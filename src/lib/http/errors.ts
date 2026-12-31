// ---------------------------------------------------------------------------
// 统一 API 错误响应构造器。
//
// 契约：`{ error: string, code: ApiErrorCode, ...extra }`
//   - `error`：中文具体原因 —— 中文界面直接展示（保留“仅拥有者可删除”这类上下文），
//     也兼容 SDK / curl 等非 UI 调用方；
//   - `code`：稳定机器码（目录见 @kai/shared/errors），英文界面由前端按 code 映射
//     `apiError.*` 文案；未登记 code / 缺失时按 HTTP 状态兜底。
//
// 新路由错误一律用这里构造（不要退回手写 `NextResponse.json({ error }, { status })`），
// 这样新错误天然带 code，英文界面不会再出现中文兜底。extra 字段（currentVersion /
// retryAfter / locked 等）原样并入响应体，不影响既有前端读取。
// ---------------------------------------------------------------------------

import { NextResponse } from "next/server";
import type { ApiErrorCode, ApiErrorPayload } from "@kai/shared/errors";

/** 通用构造器：需要自定义状态码 / 具体中文原因 / 额外字段时使用。 */
export function apiError(
  status: number,
  code: ApiErrorCode,
  error: string,
  extra?: Record<string, unknown>
): NextResponse {
  const payload: ApiErrorPayload = { error, code };
  return NextResponse.json({ ...payload, ...(extra ?? {}) }, { status });
}

/** 401：未登录或会话失效（默认文案与既有路由一致）。 */
export function apiUnauthorized(error = "未登录"): NextResponse {
  return apiError(401, "unauthorized", error);
}

/** 403：权限不足 / 越权访问。 */
export function apiForbidden(error = "权限不足"): NextResponse {
  return apiError(403, "forbidden", error);
}

/** 400：请求语义无效（字段校验请继续走 parseBody → invalid_body）。 */
export function apiBadRequest(error = "请求无效"): NextResponse {
  return apiError(400, "bad_request", error);
}

/** 404：资源不存在。 */
export function apiNotFound(error = "资源不存在"): NextResponse {
  return apiError(404, "not_found", error);
}

/** 503：依赖或队列暂时不可用。 */
export function apiServiceUnavailable(error = "服务暂时不可用，请稍后重试"): NextResponse {
  return apiError(503, "service_unavailable", error);
}

/** 500：内部错误（不要泄漏底层异常文本）。 */
export function apiInternalError(error = "服务器内部错误，请稍后重试"): NextResponse {
  return apiError(500, "internal_error", error);
}
