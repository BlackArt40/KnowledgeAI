// Batch 2: API contract — the hand-maintained OpenAPI spec must describe real
// routes, every $ref must resolve, and dropping a route from the public surface
// has to be a deliberate change (the known-gap list below is a ratchet, not a
// Dump). the /api/v1 prefix is gone, so "public surface" is the
// explicit list below instead of a directory boundary.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { OPENAPI_SPEC } from "./spec";
import { CreateKbRequest } from "@kai/shared/contracts/kb";
import { AskRequest } from "@kai/shared/contracts/chat";
import { AgentRunRequest } from "@kai/shared/contracts/agent";
import { CreateWebhookRequest, UpdateWebhookRequest } from "@kai/shared/contracts/webhooks";
import { KbListResponseSchema, KbCreateResponseSchema } from "@kai/shared/contracts/responses";

type Op = {
  summary?: string;
  description?: string;
  security?: unknown[];
  responses?: Record<string, unknown>;
  requestBody?: unknown;
};
type PathItem = Record<string, Op | unknown>;
type Spec = {
  openapi?: string;
  info?: { title?: string; version?: string };
  servers?: unknown[];
  tags?: { name: string }[];
  paths?: Record<string, PathItem>;
  components?: {
    schemas?: Record<string, unknown>;
    responses?: Record<string, unknown>;
    parameters?: Record<string, unknown>;
  };
};

const spec = OPENAPI_SPEC as Spec;
const METHODS = ["get", "post", "put", "patch", "delete"];
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const API_ROOT = join(process.cwd(), "src", "app", "api");

/** /api/x/{id} -> src/app/api/x/[id]/route.ts */
function routeFileFor(path: string): string {
  const segments = path
    .replace(/^\/api\//, "")
    .split("/")
    .filter(Boolean)
    .map((s) => s.replace(/^\{(.+)\}$/, "[$1]"));
  return join(process.cwd(), "src", "app", "api", ...segments, "route.ts");
}

const documented = Object.keys(spec.paths ?? {});

/**
 * Non-public API surface: every route file + HTTP method that intentionally is
 * NOT in the OpenAPI document (dashboard/session flows, SSE, admin, internal
 * upload, callback tokens, ...). Reverse ratchet: a new route.ts method fails
 * the test below until it is either documented in spec.ts or added here as a
 * deliberate product decision. Keep sorted by path.
 */
const INTERNAL_ROUTES: Record<string, string[]> = {
  "/api/admin": ["GET"],
  "/api/admin/audit": ["GET"],
  "/api/admin/cleanup": ["POST"],
  "/api/admin/config": ["GET", "PATCH"],
  "/api/admin/kbs": ["GET"],
  "/api/admin/logs": ["GET"],
  "/api/admin/monitoring": ["GET"],
  "/api/admin/monitoring/traces": ["GET"],
  "/api/admin/ratelimit": ["GET"],
  "/api/admin/users": ["GET"],
  "/api/admin/users/{id}": ["DELETE", "PATCH"],
  "/api/agent/public/{id}": ["GET"],
  "/api/agent/tasks": ["GET"],
  "/api/agent/tasks/{id}/cancel": ["POST"],
  "/api/agent/tasks/{id}": ["DELETE", "GET"],
  "/api/agent/tasks/{id}/comments": ["GET", "POST"],
  "/api/agent/tasks/{id}/comments/{cid}": ["DELETE"],
  "/api/agent/tasks/{id}/export": ["GET"],
  "/api/agent/tasks/{id}/report": ["PUT"],
  "/api/agent/tasks/{id}/share": ["GET", "PUT"],
  "/api/agent/tasks/{id}/versions": ["GET", "POST"],
  "/api/agent/tasks/{id}/versions/{vid}": ["GET", "POST"],
  "/api/api-keys": ["GET", "POST"],
  "/api/api-keys/logs": ["GET"],
  "/api/api-keys/{id}": ["DELETE", "PATCH"],
  "/api/auth/2fa-enroll": ["POST"],
  "/api/auth/forgot-password": ["POST"],
  "/api/auth/login": ["POST"],
  "/api/auth/logout": ["POST"],
  "/api/auth/me": ["DELETE", "PATCH"],
  "/api/auth/oauth/bridge": ["GET"],
  "/api/auth/oauth/link": ["DELETE"],
  "/api/auth/register": ["POST"],
  "/api/auth/reset-password": ["POST"],
  "/api/auth/verify-email": ["POST"],
  "/api/auth/verify-email/resend": ["POST"],
  "/api/auth/{nextauth}": ["GET", "POST"],
  "/api/chat/conversations": ["GET", "POST"],
  "/api/chat/conversations/shared": ["GET"],
  "/api/chat/conversations/{id}": ["DELETE", "GET", "PATCH"],
  "/api/chat/conversations/{id}/events": ["GET"],
  "/api/chat/conversations/{id}/messages/{mid}/feedback": ["POST"],
  "/api/chat/feedback": ["GET"],
  "/api/health": ["GET"],
  "/api/health/db": ["GET"],
  "/api/health/ready": ["GET"],
  "/api/knowledge-base/recommend": ["GET"],
  "/api/knowledge-base/{id}": ["DELETE", "GET", "PATCH"],
  "/api/knowledge-base/{id}/documents": ["POST"],
  "/api/knowledge-base/{id}/documents/{docId}": ["DELETE", "GET", "PATCH"],
  "/api/knowledge-base/{id}/documents/{docId}/content": ["PUT"],
  "/api/knowledge-base/{id}/documents/{docId}/reindex": ["POST"],
  "/api/knowledge-base/{id}/documents/{docId}/share": ["DELETE", "GET", "POST"],
  "/api/knowledge-base/{id}/events": ["GET"],
  "/api/knowledge-base/{id}/graph": ["GET"],
  "/api/knowledge-base/{id}/graph/search": ["GET"],
  "/api/knowledge-base/{id}/reindex": ["POST"],
  "/api/knowledge-base/{id}/share": ["DELETE", "GET", "POST"],
  "/api/knowledge-base/{id}/upload": ["POST"],
  "/api/models": ["GET", "POST"],
  "/api/models/fetch-list": ["POST"],
  "/api/models/test": ["POST"],
  "/api/models/{id}": ["DELETE", "PATCH"],
  "/api/notifications": ["GET", "POST"],
  "/api/notifications/events": ["GET"],
  "/api/notifications/preferences": ["GET", "PATCH"],
  "/api/notifications/{id}/read": ["PATCH"],
  "/api/obs/report": ["POST"],
  "/api/openapi.json": ["GET"],
  "/api/search": ["GET"],
  "/api/security": ["GET"],
  "/api/security/2fa": ["POST"],
  "/api/security/export": ["GET"],
  "/api/security/privacy": ["PATCH"],
  "/api/security/sessions": ["DELETE"],
  "/api/security/sessions/{id}": ["DELETE"],
  "/api/share/doc/{token}": ["GET"],
  "/api/share/kb/{token}": ["GET"],
  "/api/team": ["GET", "PATCH"],
  "/api/team/activity": ["GET"],
  "/api/team/audit": ["GET"],
  "/api/team/invite": ["POST"],
  "/api/team/invite/accept": ["POST"],
  "/api/team/invite/reject": ["POST"],
  "/api/team/kb-access": ["PATCH"],
  "/api/team/presence/events": ["GET"],
  "/api/upload/chunk/init": ["POST"],
  "/api/upload/chunk/{uploadId}": ["DELETE", "POST"],
  "/api/upload/chunk/{uploadId}/complete": ["POST"],
  "/api/upload/chunk/{uploadId}/status": ["GET"],
  "/api/usage": ["GET"],
  "/api/workspaces": ["GET", "PATCH", "POST"],
  "/api/workspaces/members": ["DELETE", "GET", "PATCH", "POST"],
};

function listRouteFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listRouteFiles(full, out);
    else if (entry.name === "route.ts") out.push(full);
  }
  return out;
}

/** src/app/api/x/[id]/route.ts -> /api/x/{id} */
function routePathFor(file: string): string {
  const rel = relative(join(process.cwd(), "src", "app"), file).split(sep).join("/");
  const segments = rel
    .replace(/^api\//, "")
    .replace(/\/route\.ts$/, "")
    .split("/")
    .map((s) => s.replace(/^\[(?:\.\.\.)?(.+)\]$/, "{$1}"));
  return `/api/${segments.join("/")}`;
}

/** HTTP methods a route.ts exports (handles `export const GET`, `export async function POST`, `export const { GET, POST } = ...`). */
function exportedMethods(source: string): string[] {
  const found = new Set<string>();
  for (const m of source.matchAll(
    /^export\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm
  )) {
    found.add(m[1]);
  }
  for (const m of source.matchAll(/^export\s+(?:const\s+)?\{([^}]+)\}/gm)) {
    for (const raw of m[1].split(",")) {
      const token = raw.trim().split(/\s+as\s+/).pop()?.split(":")[0].trim();
      if (token && HTTP_METHODS.includes(token)) found.add(token);
    }
  }
  return [...found].sort();
}

function collectRouteSurface(): Set<string> {
  const ops = new Set<string>();
  for (const file of listRouteFiles(API_ROOT)) {
    const path = routePathFor(file);
    for (const method of exportedMethods(readFileSync(file, "utf8"))) {
      if (method === "HEAD" || method === "OPTIONS") continue;
      ops.add(`${method} ${path}`);
    }
  }
  return ops;
}

function collectSpecOperations(): Set<string> {
  const ops = new Set<string>();
  for (const path of documented) {
    for (const method of METHODS) {
      if (spec.paths![path][method]) ops.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return ops;
}

function collectInternalOperations(): Set<string> {
  const ops = new Set<string>();
  for (const [path, methods] of Object.entries(INTERNAL_ROUTES)) {
    for (const method of methods) ops.add(`${method} ${path}`);
  }
  return ops;
}

describe("OpenAPI document shape", () => {
  it("declares OpenAPI 3, a server and the API info block", () => {
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info?.title).toBe("KnowledgeAI API");
    expect(spec.info?.version).toBe("v1");
    expect(spec.servers?.length).toBeGreaterThan(0);
    expect((spec.tags ?? []).map((t) => t.name)).toEqual(
      expect.arrayContaining(["Knowledge Bases", "Chat", "Agent", "Webhooks", "Account"])
    );
  });

  it("only documents /api paths, each with at least one operation", () => {
    expect(documented.length).toBeGreaterThan(0);
    for (const path of documented) {
      expect(path.startsWith("/api/")).toBe(true);
      const operations = Object.keys(spec.paths![path]).filter((k) => METHODS.includes(k));
      expect(operations.length).toBeGreaterThan(0);
    }
  });

  it("gives every operation a summary, a bearer security requirement and a 2xx response", () => {
    for (const path of documented) {
      for (const method of METHODS) {
        const op = spec.paths![path][method] as Op | undefined;
        if (!op) continue;
        expect(op.summary, `${method.toUpperCase()} ${path} summary`).toBeTruthy();
        expect(op.security, `${method.toUpperCase()} ${path} security`).toEqual([{ bearerAuth: [] }]);
        const codes = Object.keys(op.responses ?? {});
        expect(codes.some((c) => c.startsWith("2")), `${method.toUpperCase()} ${path} 2xx`).toBe(true);
      }
    }
  });

  it("resolves every $ref to a declared component", () => {
    const refs = new Set<string>();
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(collect);
        return;
      }
      if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (k === "$ref" && typeof v === "string") refs.add(v);
          else collect(v);
        }
      }
    };
    collect(spec.paths);
    collect(spec.components);

    expect(refs.size).toBeGreaterThan(0);
    for (const ref of refs) {
      const m = /^#\/components\/(schemas|responses|parameters)\/(.+)$/.exec(ref);
      expect(m, `malformed $ref: ${ref}`).not.toBeNull();
      const bucket =
        m![1] === "schemas"
          ? spec.components?.schemas
          : m![1] === "responses"
            ? spec.components?.responses
            : spec.components?.parameters;
      expect(bucket?.[m![2]], `unresolved $ref: ${ref}`).toBeDefined();
    }
  });
});

describe("spec ↔ contracts", () => {
  // 请求体 schema 不再手写：文档必须与 @kai/shared/contracts 的 zod schema 完全一致，
  // 否则路由校验和 API 文档会各自漂移。
  const cases: [string, z.ZodType][] = [
    ["CreateKbRequest", CreateKbRequest],
    ["ChatRequest", AskRequest],
    ["AgentRunRequest", AgentRunRequest],
    ["CreateWebhookRequest", CreateWebhookRequest],
    ["UpdateWebhookRequest", UpdateWebhookRequest],
  ];

  it("generates every documented request schema from its zod contract", () => {
    for (const [name, schema] of cases) {
      const expected = z.toJSONSchema(schema, {
        target: "openapi-3.0",
        io: "input",
        unrepresentable: "any",
      });
      expect(spec.components?.schemas?.[name], name).toEqual(expected);
    }
  });

  it("points every requestBody at one of those generated schemas", () => {
    const generated = new Set(cases.map(([name]) => `#/components/schemas/${name}`));
    for (const path of documented) {
      for (const method of METHODS) {
        const op = spec.paths![path][method] as Op | undefined;
        const ref = (op?.requestBody as { content?: Record<string, { schema?: { $ref?: string } }> } | undefined)
          ?.content?.["application/json"]?.schema?.$ref;
        if (!ref) continue;
        expect(generated.has(ref), `${method.toUpperCase()} ${path} -> ${ref}`).toBe(true);
      }
    }
  });

  // 已建 zod 响应契约的响应 schema 同样单源生成（io: "output"），防止文档与序列化契约漂移。
  const responseCases: [string, z.ZodType][] = [
    ["KbListResponse", KbListResponseSchema],
    ["KbResponse", KbCreateResponseSchema],
  ];

  it("generates every contracted response schema from its zod contract", () => {
    for (const [name, schema] of responseCases) {
      const expected = z.toJSONSchema(schema, {
        target: "openapi-3.0",
        io: "output",
        unrepresentable: "any",
      });
      expect(spec.components?.schemas?.[name], name).toEqual(expected);
    }
  });

  it("points KB responses at the zod-generated component schemas", () => {
    const successRef = (path: string, method: string, status: string): string | undefined =>
      (
        (spec.paths![path][method] as Op).responses?.[status] as
          | { content?: Record<string, { schema?: { $ref?: string } }> }
          | undefined
      )?.content?.["application/json"]?.schema?.$ref;

    expect(successRef("/api/knowledge-base", "get", "200")).toBe("#/components/schemas/KbListResponse");
    expect(successRef("/api/knowledge-base", "post", "201")).toBe("#/components/schemas/KbResponse");

    // 未接回 zod 契约的组件仍是字面量 schema（非 undefined），由上方 $ref 测试保证可解析。
    for (const literal of ["Error", "MeResponse", "WebhookResponse", "WebhookListResponse"]) {
      expect(spec.components?.schemas?.[literal], literal).toBeDefined();
    }
  });
});

describe("spec ↔ filesystem drift", () => {
  it("has a route file for every documented path", () => {
    for (const path of documented) {
      expect(statSync(routeFileFor(path), { throwIfNoEntry: false }), `missing route for ${path}`).toBeTruthy();
    }
  });

  it("exports every documented method from its route file", () => {
    for (const path of documented) {
      const actual = exportedMethods(readFileSync(routeFileFor(path), "utf8"));
      for (const method of METHODS) {
        if (!spec.paths![path][method]) continue;
        expect(actual, `${method.toUpperCase()} ${path} missing from route.ts`).toContain(method.toUpperCase());
      }
    }
  });

  it("classifies every route method as public spec or frozen internal surface", () => {
    // Reverse check: a new route.ts export must be a deliberate change - either
    // documented in spec.ts or added to INTERNAL_ROUTES. The internal list is
    // frozen in both directions (no stale entries, no overlap with the spec).
    const actual = collectRouteSurface();
    const publicOps = collectSpecOperations();
    const internalOps = collectInternalOperations();
    const problems: string[] = [];

    for (const op of actual) {
      if (!publicOps.has(op) && !internalOps.has(op)) {
        problems.push(`unclassified route method: ${op} (add to spec.ts or INTERNAL_ROUTES)`);
      }
    }
    for (const op of publicOps) {
      if (!actual.has(op)) problems.push(`spec documents missing route method: ${op}`);
      if (internalOps.has(op)) problems.push(`route method both public and internal: ${op}`);
    }
    for (const op of internalOps) {
      if (!actual.has(op)) problems.push(`stale INTERNAL_ROUTES entry: ${op}`);
    }

    expect(problems).toEqual([]);
    expect(actual.size).toBe(publicOps.size + internalOps.size);
  });
});
