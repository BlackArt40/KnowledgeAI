// 模型添加/编辑表单纯逻辑：Base URL 归一化（Cherry Studio formatApiHost 思路）、
// 真实请求 URL 预览、以及上游/网络错误分类为纯 ASCII code（由 UI 映射到 t() 文案）。
// 字符串字面量全为 ASCII，不含中文。

export type UrlNote = "addedV1" | "strippedSuffix" | "trimmedSlash" | "literalHash" | "invalidUrl";

export interface UrlNormalization {
  baseUrl: string;
  chatUrl: string;
  changed: boolean;
  notes: UrlNote[];
}

/**
 * 归一化 Base URL：
 * 1. trim 并剥掉首尾包裹引号（粘贴常见问题）；
 * 2. 末尾 `#` = 逃逸阀：去掉 #，保留填写的路径，不自动补 /v1；
 * 3. 用户误把 /chat/completions 或 /embeddings 填进 Base URL → 剥掉该操作后缀；
 * 4. 去掉尾部所有斜杠（避免双斜杠导致网关 404/401）；
 * 5. 非 literal 且路径里没有 /v数字 版本段（也非 Azure /deployments/）→ 自动补 /v1。
 */
export function normalizeBaseUrl(raw: string): UrlNormalization {
  const notes: UrlNote[] = [];
  let s = raw.trim();
  const original = s;
  s = s.replace(/^["']+/, "").replace(/["']+$/, "").trim();
  if (!s) return { baseUrl: "", chatUrl: "", changed: false, notes: [] };

  let literal = false;
  if (s.endsWith("#")) {
    literal = true;
    s = s.slice(0, -1).trim();
    notes.push("literalHash");
  }

  const trimmedSlash = s.replace(/\/+$/g, "");
  if (trimmedSlash !== s && !notes.includes("literalHash")) notes.push("trimmedSlash");
  s = trimmedSlash;

  if (!literal && /\/(chat\/completions|completions|embeddings)$/i.test(s)) {
    s = s.replace(/\/(chat\/completions|completions|embeddings)$/i, "").replace(/\/+$/g, "");
    notes.push("strippedSuffix");
  }

  let parsed: URL;
  try {
    parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
  } catch {
    notes.push("invalidUrl");
    return { baseUrl: s, chatUrl: s, changed: s !== raw, notes };
  }

  if (!literal) {
    const hasVersion = /\/v\d+(?:\/|$)/i.test(parsed.pathname) || /\/deployments\//i.test(parsed.pathname);
    if (!hasVersion) {
      s = `${s}/v1`;
      notes.push("addedV1");
    }
  }

  return {
    baseUrl: s,
    chatUrl: `${s}/chat/completions`,
    changed: s !== original || s !== raw,
    notes,
  };
}

export type ModelErrorCode =
  | "http400"
  | "http401"
  | "http403"
  | "http404"
  | "http429"
  | "http5xx"
  | "network"
  | "baseUrlBlocked"
  | "unknown";

export interface ErrorShape {
  message: string;
  status: number | null;
}

export function parseErrorShape(err: unknown): ErrorShape {
  const e = err as { message?: unknown; status?: unknown } | null | undefined;
  const message =
    e && typeof e.message === "string" && e.message
      ? e.message
      : typeof err === "string"
        ? err
        : "";
  const status = e && typeof e.status === "number" ? e.status : null;
  return { message, status };
}

/**
 * 后端安全约束不允许回显上游响应 body，只透传 `HTTP <status>` 或通用网络错误文案，
 * 因此在这里按 ASCII 规则分类为稳定错误码，UI 再翻译为可操作的排查建议。
 */
export function classifyModelError(message: string, httpStatus?: number | null): ModelErrorCode {
  const msg = message || "";
  if (/LLM_ALLOW_PRIVATE_BASE_URL/i.test(msg)) return "baseUrlBlocked";
  const m = /HTTP\s+(\d{3})/i.exec(msg);
  if (m) {
    const code = Number(m[1]);
    if (code === 400) return "http400";
    if (code === 401) return "http401";
    if (code === 403) return "http403";
    if (code === 404) return "http404";
    if (code === 429) return "http429";
    if (code >= 500) return "http5xx";
    return "unknown";
  }
  if (/timeout|timed out|abort|econnrefused|enotfound|fetch failed/i.test(msg)) return "network";
  if (httpStatus === 502) return "network";
  if (httpStatus === 400) return "baseUrlBlocked";
  return "unknown";
}

/** 去首尾空白并去重（大小写敏感——服务商模型 ID 大小写敏感）。 */
export function dedupeModelIds(ids: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = (raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
