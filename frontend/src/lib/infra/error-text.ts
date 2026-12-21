// ---------------------------------------------------------------------------
// 服务端错误 → 当前 UI 语言提示（2026-12-18 P1-4）。
//
// 与服务端响应契约 `{ error, code, ...extra }` 配套：错误码目录在
// @kai/shared/errors（i18n 文案在 apiError.* 命名空间）。
//   - 中文界面：服务端 error 已是具体中文原因，优先展示（保留路由上下文，
//     例如“仅拥有者可删除”）；缺失时按 code / HTTP 状态 / 通用文案兜底。
//   - 英文界面：绝不回显服务端中文串 —— code 映射 → HTTP 状态兜底 → 通用文案。
// ---------------------------------------------------------------------------
import { getI18nInstance, normalizeLocale } from "@kai/shared/i18n/translate";
import {
  API_ERROR_GENERIC_KEY,
  API_ERROR_I18N_KEYS,
  API_ERROR_STATUS_KEYS,
} from "@kai/shared/errors";

export interface ServerErrorPayload {
  status?: number;
  code?: string;
  message?: string | null;
}

function translateKey(key: string | undefined): string | null {
  if (!key) return null;
  const text = getI18nInstance().t(key);
  return typeof text === "string" && text && text !== key ? text : null;
}

/** 解析服务端错误为当前语言文案；无可用输入时返回 null（调用方走自己的 fallback）。 */
export function localizeApiError(input: ServerErrorPayload | null | undefined): string | null {
  if (!input) return null;
  const locale = normalizeLocale(getI18nInstance().language);
  const codeKey =
    input.code && Object.prototype.hasOwnProperty.call(API_ERROR_I18N_KEYS, input.code)
      ? API_ERROR_I18N_KEYS[input.code as keyof typeof API_ERROR_I18N_KEYS]
      : undefined;
  const statusKey =
    input.status !== undefined ? API_ERROR_STATUS_KEYS[input.status] : undefined;
  const serverMessage =
    typeof input.message === "string" && input.message.trim() ? input.message.trim() : null;

  if (locale === "zh-CN") {
    return (
      serverMessage ??
      translateKey(codeKey) ??
      translateKey(statusKey) ??
      translateKey(API_ERROR_GENERIC_KEY)
    );
  }
  return (
    translateKey(codeKey) ??
    translateKey(statusKey) ??
    translateKey(API_ERROR_GENERIC_KEY)
  );
}
