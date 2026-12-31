// 请求体契约的公共基元。
//
// 单一事实源：每个 API 的请求体现在由 `contracts/<domain>.ts` 的 zod schema
// 描述，服务端用 `src/lib/http/body.ts` 的 `parseBody` 校验，前端只 `import
// type` 取 `z.infer` 结果（类型擦除，zod 不进浏览器包）。
//
// 400 语义统一为：{ error, code: "invalid_body", issues: [{ path, message }] }
// `error` 取第一条 issue 的中文 message，保持既有 UI 直接展示 `json.error` 的行为。
import { z } from "zod";
import type { ApiErrorCode } from "../errors";

export const INVALID_BODY_CODE = "invalid_body" satisfies ApiErrorCode;

export interface ContractIssue {
  path: string;
  message: string;
}

export type BodyValidation<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; issues: ContractIssue[] };

/** 校验已解析的 JSON（JSON 解析失败由调用方负责）。 */
export function validateJsonBody<S extends z.ZodType>(schema: S, raw: unknown): BodyValidation<z.output<S>> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, data: parsed.data as z.output<S> };
  const issues: ContractIssue[] = parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
  return { ok: false, error: issues[0]?.message ?? "请求参数不合法", issues };
}
