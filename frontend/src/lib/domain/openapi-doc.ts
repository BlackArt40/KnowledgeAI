// OpenAPI 参考页纯逻辑（无 UI 依赖）：把 /api/openapi.json 解析为分组端点模型、
// 参数表行、可读示例 JSON 与可直接复制的 cURL / JavaScript / Python 代码片段。
// 字符串字面量全部为 ASCII；界面中文文案统一由调用方经 t() 提供。

export type SampleLang = "curl" | "javascript" | "python";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type JsonSchema = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OpenApiSpec = Record<string, any>;

export interface ParamRow {
  name: string;
  typeLabel: string;
  required: boolean;
  description: string;
  enumValues: string[];
  hasDefault: boolean;
  defaultLabel: string;
}

export interface ResponseRow {
  code: string;
  description: string;
}

export interface EndpointDoc {
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  tag: string;
  scope: string;
  sse: boolean;
  pathParams: ParamRow[];
  bodyParams: ParamRow[];
  hasBody: boolean;
  bodyExample: string;
  responses: ResponseRow[];
  responseExample: string;
}

export interface EndpointGroup {
  tag: string;
  description: string;
  endpoints: EndpointDoc[];
}

export interface ParsedDocs {
  groups: EndpointGroup[];
  errorRows: ResponseRow[];
  version: string;
  oasVersion: string;
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const DEFAULT_TOKEN = "kai_sk_your_key_here";

/** 解析 `#/components/...` 指针（仅限对象引用，防循环）。 */
export function resolvePointer(spec: OpenApiSpec, ref: string): JsonSchema {
  if (!ref.startsWith("#/")) return {};
  const parts = ref.slice(2).split("/");
  let cur: unknown = spec;
  for (const part of parts) {
    if (!cur || typeof cur !== "object") return {};
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur && typeof cur === "object" ? (cur as JsonSchema) : {};
}

/** 解引用顶层 `$ref`（带深度保护）。 */
export function derefSchema(spec: OpenApiSpec, node: unknown): JsonSchema {
  let cur = (node ?? {}) as JsonSchema;
  for (let i = 0; i < 8 && cur && typeof cur.$ref === "string"; i++) {
    cur = resolvePointer(spec, cur.$ref);
  }
  return cur ?? {};
}

function typeLabel(spec: OpenApiSpec, schema: JsonSchema): string {
  const s = derefSchema(spec, schema);
  if (Array.isArray(s.type)) return s.type.join(" | ");
  if (s.type === "array") {
    const item = derefSchema(spec, s.items ?? {});
    return `${item.type ?? "object"}[]`;
  }
  return s.type ?? (s.properties ? "object" : "any");
}

function toParamRow(spec: OpenApiSpec, name: string, schemaLike: JsonSchema, required: boolean): ParamRow {
  const s = derefSchema(spec, schemaLike);
  return {
    name,
    typeLabel: typeLabel(spec, s),
    required: Boolean(required),
    description: typeof s.description === "string" ? s.description : "",
    enumValues: Array.isArray(s.enum) ? s.enum.map((v: unknown) => String(v)) : [],
    hasDefault: s.default !== undefined,
    defaultLabel: s.default === undefined ? "" : String(s.default),
  };
}

/** 按字段名给贴合语义的字符串示例值（ASCII）。 */
function stringExample(name: string): string {
  switch (name) {
    case "kbId": return "kb_123";
    case "id": return "id_123";
    case "conversationId": return "conv_123";
    case "messageId": return "msg_123";
    case "name": return "Product docs";
    case "query": return "What formats are supported?";
    case "topic": return "AI industry trends 2026";
    case "url": return "https://example.com/webhook";
    case "secret": return "whsec_example_secret";
    case "email": return "dev@example.com";
    default: return "string";
  }
}

/** 由 JSON Schema 生成紧凑示例值：必选字段全带，可选标量最多带 4 个（复杂数组省略）。 */
export function sampleFromSchema(
  spec: OpenApiSpec,
  schemaLike: JsonSchema,
  depth = 0,
  nameHint = ""
): unknown {
  const s = derefSchema(spec, schemaLike);
  if (s.example !== undefined) return s.example;
  if (depth > 0 && s.default !== undefined) return s.default;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  const rawType = Array.isArray(s.type) ? s.type.find((t: string) => t !== "null") : s.type;
  if (s.type === "null") return null;
  if (rawType === "object" || (!rawType && s.properties)) {
    if (depth >= 5) return {};
    const props = (s.properties ?? {}) as Record<string, JsonSchema>;
    const required = new Set<string>((s.required ?? []) as string[]);
    const keys = Object.keys(props).filter((k) => {
      if (required.has(k) || depth > 0) return true;
      const ps = derefSchema(spec, props[k]);
      const t = Array.isArray(ps.type) ? ps.type[0] : ps.type;
      if (t === "array" && !s?.items) return true;
      if (t === "array") {
        const it = derefSchema(spec, ps.items ?? {});
        return it.type !== "object" && !it.properties;
      }
      return true;
    });
    const limited =
      depth === 0
        ? [...keys.filter((k) => required.has(k)), ...keys.filter((k) => !required.has(k)).slice(0, 4)]
        : keys;
    const out: Record<string, unknown> = {};
    for (const k of limited) out[k] = sampleFromSchema(spec, props[k], depth + 1, k);
    return out;
  }
  if (rawType === "array") return [sampleFromSchema(spec, s.items ?? {}, depth + 1, nameHint)];
  if (rawType === "number" || rawType === "integer") return s.default ?? (nameHint === "temperature" ? 0.7 : 1);
  if (rawType === "boolean") return s.default ?? true;
  if (rawType === "null") return null;
  return stringExample(nameHint);
}

function concretePath(path: string, params: ParamRow[]): string {
  return path.replace(/\{([^}]+)\}/g, (_m, key: string) => {
    const p = params.find((x) => x.name === key);
    return stringExample(p?.name ?? key);
  });
}

function isSseResponse(spec: OpenApiSpec, responses: Record<string, JsonSchema>): boolean {
  const ok = responses["200"] ?? responses["201"] ?? {};
  return Boolean(derefSchema(spec, ok)?.content?.["text/event-stream"]);
}

function sseExample(path: string): string {
  if (path === "/api/chat") {
    return [
      'data: {"type":"sources","count":1}',
      'data: {"type":"token","text":"Supported"}',
      'data: {"type":"token","text":" formats include PDF"}',
      'data: {"type":"done","messageId":"msg_123","conversationId":"conv_123"}',
    ].join("\n\n");
  }
  return [
    'data: {"type":"init","taskId":"task_123"}',
    'data: {"type":"step","step":{"stage":"searcher","status":"running"}}',
    'data: {"type":"done","task":{"id":"task_123","status":"completed"}}',
  ].join("\n\n");
}

function extractScope(description: string): string {
  const m = /scope[^a-z0-9]+([a-z]+:[a-z]+)/i.exec(description ?? "");
  return m ? m[1] : "";
}

/** 从 OpenAPI 规范提取结构化参考文档模型。 */
export function parseOpenApiDocs(spec: OpenApiSpec): ParsedDocs {
  const tags = Array.isArray(spec?.tags) ? spec.tags : [];
  const tagOrder = new Map<string, number>(tags.map((t: JsonSchema, i: number) => [String(t.name), i]));
  const groupsMap = new Map<string, EndpointGroup>();

  const pushEndpoint = (path: string, method: string, op: JsonSchema, item: JsonSchema) => {
    const tag = Array.isArray(op.tags) && op.tags.length > 0 ? String(op.tags[0]) : "General";
    const tagMeta = tags.find((t: JsonSchema) => t.name === tag);
    const group: EndpointGroup = groupsMap.get(tag) ?? {
      tag,
      description: tagMeta?.description ?? "",
      endpoints: [],
    };
    const responsesObj = (op.responses ?? {}) as Record<string, JsonSchema>;
    const responses: ResponseRow[] = Object.entries(responsesObj).map(([code, r]) => {
      const resolved = derefSchema(spec, r);
      return { code, description: resolved.description ?? "" };
    });
    const paramList: JsonSchema[] = [
      ...((item.parameters ?? []) as JsonSchema[]),
      ...((op.parameters ?? []) as JsonSchema[]),
    ].map((p) => derefSchema(spec, p));
    const pathParams = paramList.map((p) => toParamRow(spec, p.name, p.schema ?? {}, Boolean(p.required)));

    const reqSchema = op.requestBody?.content?.["application/json"]?.schema;
    const reqDeref = derefSchema(spec, reqSchema);
    const bodyParams: ParamRow[] = reqDeref.properties
      ? Object.entries(reqDeref.properties as Record<string, JsonSchema>).map(([k, sub]) =>
          toParamRow(spec, k, sub, ((reqDeref.required ?? []) as string[]).includes(k))
        )
      : [];
    const hasBody = Boolean(reqSchema);
    const sse = isSseResponse(spec, responsesObj);
    const bodyExample = hasBody ? JSON.stringify(sampleFromSchema(spec, reqSchema, 0), null, 2) : "";

    let responseExample = "";
    if (sse) {
      responseExample = sseExample(path);
    } else {
      const okEntry = Object.entries(responsesObj).find(([c]) => c.startsWith("2"));
      if (okEntry) {
        const content = derefSchema(spec, okEntry[1]).content ?? {};
        const media = content["application/json"] ?? Object.values(content)[0];
        if (media) {
          const val = sampleFromSchema(spec, (media as JsonSchema).schema ?? {}, 0);
          responseExample = JSON.stringify(val, null, 2);
        }
      }
    }

    group.endpoints.push({
      id: `op-${method}-${path.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
      method: method.toUpperCase(),
      path,
      summary: op.summary ?? "",
      description: op.description ?? "",
      tag,
      scope: extractScope(op.description ?? ""),
      sse,
      pathParams,
      bodyParams,
      hasBody,
      bodyExample,
      responses,
      responseExample,
    });
    groupsMap.set(tag, group);
  };

  for (const [path, item] of Object.entries(spec?.paths ?? {}) as [string, JsonSchema][]) {
    for (const [method, op] of Object.entries(item)) {
      if (HTTP_METHODS.has(method) && op && typeof op === "object") {
        pushEndpoint(path, method, op, item);
      }
    }
  }

  const groups = [...groupsMap.values()].sort(
    (a, b) => (tagOrder.get(a.tag) ?? 999) - (tagOrder.get(b.tag) ?? 999)
  );

  // 常用错误码：按常见顺序从 components.responses 提取描述
  const compResponses = (spec?.components?.responses ?? {}) as Record<string, JsonSchema>;
  const errorRows: ResponseRow[] = [];
  const byCode = new Map<string, string>();
  for (const [key, r] of Object.entries(compResponses)) {
    const resolved = derefSchema(spec, r);
    if (key === "BadRequest") byCode.set("400", resolved.description ?? "");
    else if (key === "Unauthorized") byCode.set("401", resolved.description ?? "");
    else if (key === "Forbidden" || key === "ForbiddenScope") {
      if (!byCode.has("403")) byCode.set("403", resolved.description ?? "");
      if (key === "ForbiddenScope") byCode.set("403", byCode.get("403") || resolved.description || "");
    } else if (key === "NotFound") byCode.set("404", resolved.description ?? "");
    else if (key === "TooManyRequests") byCode.set("429", resolved.description ?? "");
  }
  for (const code of ["400", "401", "403", "404", "429"]) {
    if (byCode.has(code)) errorRows.push({ code, description: byCode.get(code)! });
  }

  return {
    groups,
    errorRows,
    version: spec?.info?.version ?? "",
    oasVersion: spec?.openapi ?? "",
  };
}

/** 生成代码片段（请求体统一用 JSON 序列化；SSE 示例演示流式解析 data: JSON 帧）。 */
export function buildCodeSample(
  ep: EndpointDoc,
  lang: SampleLang,
  baseUrl: string,
  apiKey: string,
  bodyExample: string
): string {
  const cleanBase = baseUrl.replace(/\/$/, "");
  const url = `${cleanBase}${concretePath(ep.path, ep.pathParams)}`;
  const token = apiKey.trim() || DEFAULT_TOKEN;

  if (lang === "curl") {
    const lines = [`curl ${ep.sse ? "-sN" : "-s"} "${url}"`, `  -X ${ep.method}`];
    lines.push(`  -H "Authorization: Bearer ${token}"`);
    if (ep.hasBody) {
      const pretty = bodyExample.trim() || "{}";
      lines.push(`  -H "Content-Type: application/json"`, `  -d '${pretty}'`);
    }
    return lines.join(" \\\n");
  }

  if (lang === "javascript") {
    const headers = ep.hasBody
      ? `{\n    "Content-Type": "application/json",\n    "Authorization": "Bearer ${token}"\n  }`
      : `{ "Authorization": "Bearer ${token}" }`;
    const initLines = [`  method: "${ep.method}"`, `  headers: ${headers}`];
    if (ep.hasBody) initLines.push(`  body: JSON.stringify(${prettyBody(bodyExample, "  ")})`);
    if (!ep.sse) {
      return `const res = await fetch("${url}", {\n${initLines.join(",\n")}\n});\n\nconst data = await res.json();\nconsole.log(data);`;
    }
    return [
      `const res = await fetch("${url}", {`,
      initLines.join(",\n"),
      "});",
      "",
      "const reader = res.body.getReader();",
      "const decoder = new TextDecoder();",
      'let buffer = "";',
      "while (true) {",
      "  const { value, done } = await reader.read();",
      "  if (done) break;",
      '  buffer += decoder.decode(value, { stream: true });',
      '  const frames = buffer.split("\\n\\n");',
      '  buffer = frames.pop() ?? "";',
      "  for (const frame of frames) {",
      '    const json = frame.replace(/^data:\\s*/, "");',
      "    if (json) {",
      "      const event = JSON.parse(json); // { type: 'token' | 'sources' | 'done', ... }",
      "      console.log(event);",
      "    }",
      "  }",
      "}",
    ].join("\n");
  }

  // Python: 用 data=JSON 字符串避免 JSON true/false 与 Python 字面量不一致
  const pyHeaders = ep.hasBody
    ? `{"Content-Type": "application/json", "Authorization": "Bearer ${token}"}`
    : `{"Authorization": "Bearer ${token}"}`;
  if (!ep.sse) {
    const args = [`    "${ep.method}",`, `    "${url}",`, `    headers=${pyHeaders},`];
    if (ep.hasBody) args.push(`    data=${JSON.stringify(bodyExample)},`);
    args.push("    timeout=60,");
    return `import requests\n\nresp = requests.request(\n${args.join("\n")}\n)\nresp.raise_for_status()\nprint(resp.json())`;
  }
  const args = [`    "${ep.method}",`, `    "${url}",`, `    headers=${pyHeaders},`];
  if (ep.hasBody) args.push(`    data=${JSON.stringify(bodyExample)},`);
  args.push("    stream=True,", "    timeout=120,");
  return [
    "import json",
    "import requests",
    "",
    "resp = requests.request(",
    args.join("\n"),
    ")",
    "resp.raise_for_status()",
    "for line in resp.iter_lines(decode_unicode=True):",
    '    if line and line.startswith("data:"):',
    "        event = json.loads(line[5:].strip())",
    "        print(event)",
  ].join("\n");
}

function prettyBody(jsonText: string, indent: string): string {
  const obj = JSON.parse(jsonText || "{}");
  const lines = JSON.stringify(obj, null, 2).split("\n");
  return lines.map((l, i) => (i === 0 ? l : `${indent}${l}`)).join("\n");
}
