// 请求体解析：schema 来自 @kai/shared/contracts（单一事实源），
// 这里只负责把 HTTP 层的失败（JSON 解析失败 / 校验失败 / 体积超限）转成统一的 400 / 413。
import { NextResponse } from "next/server";
import type { z } from "zod";
import { INVALID_BODY_CODE, validateJsonBody } from "@kai/shared/contracts/http";

/** 请求体体积上限（第 0 批止血）：JSON 默认 1MB。
 *
 *  `req.json()` / `req.formData()` 会把整个 body 读进内存。此前没有任何上限，
 *  任意登录用户发一个超大 JSON 就能把进程堆打满（OOM）。multipart 上传入口
 *  的额度按各自的上传配置传入（见 `readFormData` 的调用方）。 */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

/** 413 的响应码，与 400 的 `invalid_body` 区分开（客户端可据此提示"文件/请求过大"）。 */
export const PAYLOAD_TOO_LARGE_CODE = "payload_too_large";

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

/** 统一的 413 响应体：请求体超过体积上限。 */
export function payloadTooLarge(error = "请求体过大") {
  return NextResponse.json({ error, code: PAYLOAD_TOO_LARGE_CODE }, { status: 413 });
}

type CappedBody =
  | { ok: true; bytes: ArrayBuffer }
  | { ok: false; reason: "too_large" | "invalid" };

/**
 * 读取整个请求体，但先按 `maxBytes` 封顶。
 *
 * `Content-Length` 只做快路径预检：它可以缺省（chunked）、也可以被客户端伪造，
 * 所以真正的闸门是读取时累加的**实际**字节数 —— 一旦超限立刻停止读取并丢弃，
 * 不会把超大 body 全量缓冲进内存。
 */
async function readBodyCapped(req: Request, maxBytes: number): Promise<CappedBody> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: "too_large" };
  if (!req.body) return { ok: true, bytes: new ArrayBuffer(0) };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "invalid" };
  }

  const bytes = new ArrayBuffer(total);
  const view = new Uint8Array(bytes);
  let offset = 0;
  for (const c of chunks) {
    view.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes };
}

/**
 * 读取 JSON 请求体，把“解析失败”与“body 为空”区分开。
 *
 * 供两类调用方使用：`parseBody`（常规路径），以及需要先读 body 里的某个字段
 * 做鉴权、再整体校验的端点（如 /api/workspaces/members 要先拿 workspaceId
 * 定位租户，越权调用者必须拿到 403 而不是字段校验的 400）。
 *
 * `reason` 区分失败原因：`too_large` 由调用方转成 413，`invalid` 转成 400。
 */
export async function readJsonBody(
  req: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<{ ok: true; raw: unknown } | { ok: false; raw: Record<string, never>; reason: "invalid" | "too_large" }> {
  const body = await readBodyCapped(req, maxBytes);
  if (!body.ok) return { ok: false, raw: {}, reason: body.reason };
  // 空 body 与"不是合法 JSON"同义（旧实现靠 req.json() 抛错得到同一结果）。
  if (body.bytes.byteLength === 0) return { ok: false, raw: {}, reason: "invalid" };
  try {
    return { ok: true, raw: JSON.parse(new TextDecoder().decode(body.bytes)) };
  } catch {
    return { ok: false, raw: {}, reason: "invalid" };
  }
}

/**
 * 读取 multipart/form-data，并先按 `maxBytes` 封顶（超限 413）。
 *
 * 上传入口不能直接把 `req.formData()` 交给运行时解析：那样整个文件会先被
 * 全量读进内存，配额（单文件上限 / 分片大小）只是在读完之后才能校验，攻击者
 * 用一个大 body 就能在鉴权之后打爆内存。这里先按上限收字节，再交给
 * `Response.formData()` 解析。
 */
export async function readFormData(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; form: FormData } | { ok: false; response: NextResponse }> {
  const body = await readBodyCapped(req, maxBytes);
  if (!body.ok) {
    return {
      ok: false,
      response:
        body.reason === "too_large"
          ? payloadTooLarge(`请求体过大：上限 ${(maxBytes / 1024 / 1024).toFixed(1)}MB`)
          : badRequest("无法解析表单数据"),
    };
  }
  try {
    const form = await new Response(body.bytes, {
      headers: { "content-type": req.headers.get("content-type") ?? "" },
    }).formData();
    return { ok: true, form };
  } catch {
    return { ok: false, response: badRequest("无法解析表单数据") };
  }
}

/**
 * 解析并校验 JSON 请求体。
 *
 * `lenient` 用于“空请求体也合法”的端点（如取消订阅、部分更新）：JSON 解析失败
 * 时按 `{}` 处理，而不是直接 400。体积超限永远不放过（lenient 只宽容解析失败）。
 */
export async function parseBody<S extends z.ZodType>(
  req: Request,
  schema: S,
  opts: { lenient?: boolean } = {}
): Promise<ParsedBody<S>> {
  const read = await readJsonBody(req);
  if (!read.ok) {
    if (read.reason === "too_large") return { ok: false, response: payloadTooLarge() };
    if (!opts.lenient) return { ok: false, response: badRequest("无效的请求体") };
  }
  const result = validateJsonBody(schema, read.raw);
  if (result.ok) return { ok: true, data: result.data };
  return { ok: false, response: badRequest(result.error, result.issues) };
}
