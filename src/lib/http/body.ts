// 请求体解析：schema 来自 @kai/shared/contracts（单一事实源），
// 这里只负责把 HTTP 层的失败（JSON 解析失败 / 校验失败）转成统一的 400。
import { NextResponse } from "next/server";
import type { z } from "zod";
import { INVALID_BODY_CODE, validateJsonBody } from "@kai/shared/contracts/http";

export type ParsedBody<S extends z.ZodType> =
  | { ok: true; data: z.output<S> }
  | { ok: false; response: NextResponse };

/** 统一的 400 响应体：error 取第一条中文 message，issues 给出字段级明细。 */
export function badRequest(error: string, issues?: { path: string; message: string }[]) {
  return NextResponse.json(
    issues && issues.length > 0
      ? { error, code: INVALID_BODY_CODE, issues }
      : { error, code: INVALID_BODY_CODE },
    { status: 400 }
  );
}

/**
 * 读取 JSON 请求体，把“解析失败”与“body 为空”区分开。
 *
 * 供两类调用方使用：`parseBody`（常规路径），以及需要先读 body 里的某个字段
 * 做鉴权、再整体校验的端点（如 /api/workspaces/members 要先拿 workspaceId
 * 定位租户，越权调用者必须拿到 403 而不是字段校验的 400）。
 */
export async function readJsonBody(req: Request): Promise<{ ok: true; raw: unknown } | { ok: false; raw: Record<string, never> }> {
  try {
    return { ok: true, raw: await req.json() };
  } catch {
    return { ok: false, raw: {} };
  }
}

/**
 * 解析并校验 JSON 请求体。
 *
 * `lenient` 用于“空请求体也合法”的端点（如取消订阅、部分更新）：JSON 解析失败
 * 时按 `{}` 处理，而不是直接 400。
 */
export async function parseBody<S extends z.ZodType>(
  req: Request,
  schema: S,
  opts: { lenient?: boolean } = {}
): Promise<ParsedBody<S>> {
  const read = await readJsonBody(req);
  if (!read.ok && !opts.lenient) return { ok: false, response: badRequest("无效的请求体") };
  const result = validateJsonBody(schema, read.raw);
  if (result.ok) return { ok: true, data: result.data };
  return { ok: false, response: badRequest(result.error, result.issues) };
}
