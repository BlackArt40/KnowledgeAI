// ---------------------------------------------------------------------------
// OpenAPI 3.0.3 spec for the public API.
//
// Served at GET /api/openapi.json and rendered interactively by /docs
// (Swagger UI). There is one API surface under /api/*; the operations below
// are the documented (public) subset of it. Undocumented routes stay
// internal-only.
//
// 请求体 schema 与已建 zod 响应契约的响应 schema 均从 @kai/shared/contracts
// 单源生成（与路由校验/序列化契约、前端类型同一事实源，不再手写第二份）。
// 尚未建立 zod 响应契约的响应（MeResponse、Webhook 系列响应、Error 错误体）
// 仍为下方 JSON Schema 字面量；/api/chat、/api/agent/run 为 SSE 事件流，
// 以 text/event-stream + 事件说明描述，不走 JSON schema。
//
// Auth: either an API key (`Authorization: Bearer kai_sk_...`, scope-gated
// per operation) or a session JWT (same header). Swagger UI's "Authorize"
// button accepts both.
// ---------------------------------------------------------------------------
import { z } from "zod";
import { CreateKbRequest } from "@kai/shared/contracts/kb";
import { AskRequest } from "@kai/shared/contracts/chat";
import { AgentRunRequest } from "@kai/shared/contracts/agent";
import { CreateWebhookRequest, UpdateWebhookRequest } from "@kai/shared/contracts/webhooks";
import { KbListResponseSchema, KbCreateResponseSchema } from "@kai/shared/contracts/responses";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Spec = Record<string, any>;

/**
 * zod -> OpenAPI 3.0 JSON Schema（io: "input"：描述客户端该发什么，
 * 带 .default() 的字段在 input 侧保持可选）。
 */
function requestSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: "openapi-3.0",
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
}

/**
 * zod -> OpenAPI 3.0 JSON Schema（io: "output"：描述服务端实际返回给客户端的字段）。
 */
function responseSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: "openapi-3.0",
    io: "output",
    unrepresentable: "any",
  }) as Record<string, unknown>;
}

const bearerAuth = {
  type: "http",
  scheme: "bearer",
  bearerFormat: "kai_sk_... (API key) or session JWT",
  description: "API 密钥（Bearer kai_sk_...，按 scope 授权）或登录会话 JWT",
};

/** 文档化的请求体 schema：zod 契约 -> OpenAPI components.schemas。 */
const REQUEST_SCHEMAS: Record<string, Record<string, unknown>> = {
  CreateKbRequest: requestSchema(CreateKbRequest),
  ChatRequest: requestSchema(AskRequest),
  AgentRunRequest: requestSchema(AgentRunRequest),
  CreateWebhookRequest: requestSchema(CreateWebhookRequest),
  UpdateWebhookRequest: requestSchema(UpdateWebhookRequest),
};

/** 文档化的响应 schema：zod 契约 -> OpenAPI components.schemas（键名保持已有 $ref 不变）。 */
const RESPONSE_SCHEMAS: Record<string, Record<string, unknown>> = {
  KbListResponse: responseSchema(KbListResponseSchema),
  // KbResponse 对应 POST /api/knowledge-base 201 响应体（KbCreateResponseSchema）。
  KbResponse: responseSchema(KbCreateResponseSchema),
};

export const OPENAPI_SPEC: Spec = {
  openapi: "3.0.3",
  info: {
    title: "KnowledgeAI API",
    description:
      "KnowledgeAI 开放 API（v1）。支持知识库管理、流式智能问答、Agent 调研与 Webhook 事件订阅。\n\n" +
      "鉴权方式：在 Swagger UI 点击 Authorize，填入 `kai_sk_...` API 密钥（或会话 JWT）。" +
      "API 密钥在创建时分配 scope（kb:read / kb:write / chat:read / agent:run），" +
      "API Key 调用按 scope 强制校验。",
    version: "v1",
    contact: { name: "KnowledgeAI" },
  },
  servers: [{ url: "/", description: "同源部署" }],
  tags: [
    { name: "Knowledge Bases", description: "知识库管理" },
    { name: "Chat", description: "流式智能问答（SSE）" },
    { name: "Agent", description: "Agent 调研（SSE）" },
    { name: "Webhooks", description: "Webhook 事件订阅" },
    { name: "Account", description: "身份与账户" },
  ],
  paths: {
    "/api/auth/me": {
      get: {
        tags: ["Account"],
        summary: "当前用户信息",
        description: "返回认证调用者的身份与工作区信息，SDK 可用于校验凭据。",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "用户信息",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MeResponse" } },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/api/knowledge-base": {
      get: {
        tags: ["Knowledge Bases"],
        summary: "知识库列表",
        description: "当前工作区内可见的知识库（含共享）。需要 API 密钥 scope: kb:read。",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "知识库列表",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/KbListResponse" } },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/ForbiddenScope" },
        },
      },
      post: {
        tags: ["Knowledge Bases"],
        summary: "创建知识库",
        description: "新建一个知识库。需要 API 密钥 scope: kb:write。",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateKbRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "创建成功",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/KbResponse" } },
            },
          },
          "400": { $ref: "#/components/responses/BadRequest" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/ForbiddenScope" },
        },
      },
    },
    "/api/chat": {
      post: {
        tags: ["Chat"],
        summary: "流式智能问答（SSE）",
        description:
          "对指定知识库发起问答，返回 text/event-stream。事件：`sources`（引用来源）→ `token`（增量文本）* → `done`（{ messageId, conversationId, citations, followUps }）| `error`。\n" +
          "需要 API 密钥 scope: chat:read。",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ChatRequest" } },
          },
        },
        responses: {
          "200": {
            description: "SSE 流（text/event-stream）",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
          "400": { $ref: "#/components/responses/BadRequest" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "429": { $ref: "#/components/responses/TooManyRequests" },
        },
      },
    },
    "/api/agent/run": {
      post: {
        tags: ["Agent"],
        summary: "Agent 调研（SSE）",
        description:
          "发起一次 Agent 调研任务，返回 text/event-stream。事件：`init`（{ taskId }）→ `step` * → `done`（{ task }）| `error`。任务在后台队列执行。\n" +
          "需要 API 密钥 scope: agent:run。",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/AgentRunRequest" } },
          },
        },
        responses: {
          "200": {
            description: "SSE 流（text/event-stream）",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
          "400": { $ref: "#/components/responses/BadRequest" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/api/webhooks": {
      get: {
        tags: ["Webhooks"],
        summary: "Webhook 订阅列表",
        description: "当前工作区内的 Webhook 订阅 + 最近投递记录。必需 scope: webhooks:write。",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "订阅列表",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/WebhookListResponse" } },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
      post: {
        tags: ["Webhooks"],
        summary: "创建 Webhook 订阅",
        description:
          "注册一个接收事件通知的 HTTPS 端点。投递带 `X-KAI-Signature: sha256=<HMAC(secret, body)>` 签名头，可校验来源真实性。必需 scope: webhooks:write。",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/CreateWebhookRequest" } },
          },
        },
        responses: {
          "201": {
            description: "创建成功",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/WebhookResponse" } },
            },
          },
          "400": { $ref: "#/components/responses/BadRequest" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/api/webhooks/{id}": {
      get: {
        tags: ["Webhooks"],
        summary: "Webhook 订阅详情",
        description: "单个订阅 + 投递历史。必需 scope: webhooks:write。",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/WebhookId" }],
        responses: {
          "200": {
            description: "订阅 + 投递历史",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/WebhookResponse" } },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["Webhooks"],
        summary: "更新 Webhook 订阅",
        description: "修改名称 / 地址 / 密钥 / 事件 / 启用状态。必需 scope: webhooks:write。",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/WebhookId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/UpdateWebhookRequest" } },
          },
        },
        responses: {
          "200": {
            description: "更新成功",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/WebhookResponse" } },
            },
          },
          "400": { $ref: "#/components/responses/BadRequest" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["Webhooks"],
        summary: "删除 Webhook 订阅",
        description: "删除订阅并停止后续投递。必需 scope: webhooks:write。",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/WebhookId" }],
        responses: {
          "200": {
            description: "删除成功",
            content: {
              "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/webhooks/{id}/test": {
      post: {
        tags: ["Webhooks"],
        summary: "发送测试事件",
        description: "向该订阅投递一条 `ping` 测试事件，验证端点与签名。必需 scope: webhooks:write。",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/WebhookId" }],
        responses: {
          "200": {
            description: "已排队投递",
            content: {
              "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
  },
  components: {
    securitySchemes: { bearerAuth },
    parameters: {
      WebhookId: {
        name: "id",
        in: "path",
        required: true,
        description: "Webhook 订阅 ID",
        schema: { type: "string" },
      },
    },
    responses: {
      Unauthorized: {
        description: "未登录或 API Key 无效",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "未登录" },
          },
        },
      },
      Forbidden: {
        description: "无权访问",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "无权访问该知识库" },
          },
        },
      },
      ForbiddenScope: {
        description: "API Key 缺少所需 scope",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "API Key 缺少所需权限: kb:read" },
          },
        },
      },
      NotFound: {
        description: "资源不存在",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Error" } },
        },
      },
      BadRequest: {
        description: "请求参数错误",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Error" } },
        },
      },
      TooManyRequests: {
        description: "触发限流（Retry-After 秒后重试）",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "请求过于频繁，请稍后再试", retryAfter: 30, dimension: "user" },
          },
        },
      },
    },
    schemas: {
      // 错误响应尚无 zod 响应契约（apiError 运行时组装），保留 JSON Schema 字面量。
      Error: {
        type: "object",
        properties: {
          error: { type: "string" },
          retryAfter: { type: "number", description: "限流重试秒数（429 时出现）" },
          dimension: { type: "string", description: "限流维度（429 时出现）" },
        },
      },
      // MeResponse 尚无对应 zod 响应契约，保留字面量并与 /api/auth/me 路由响应对齐。
      MeResponse: {
        type: "object",
        properties: {
          user: {
            type: "object",
            properties: {
              id: { type: "string" },
              email: { type: "string" },
              name: { type: "string" },
              role: { type: "string", enum: ["owner", "admin", "editor", "viewer"] },
              workspaceId: { type: "string" },
              workspaceName: { type: "string", description: "当前工作区名称" },
              plan: {
                type: "string",
                enum: ["free", "pro", "enterprise"],
                description: "当前工作区的生效套餐（升级写在工作区上，非用户级）",
              },
            },
          },
        },
      },
      // 请求体与已建契约的响应体 schema 由 zod 单源生成（见上方 REQUEST_SCHEMAS / RESPONSE_SCHEMAS），
      // 不要在这里手写（KbStats 已内联在 KbListResponse 的 zod 生成结果中，不再单独维护字面量）。
      ...REQUEST_SCHEMAS,
      ...RESPONSE_SCHEMAS,
      // Webhook 响应尚无 zod 响应契约（仅请求体在 contracts/webhooks.ts），保留字面量。
      WebhookResponse: {
        type: "object",
        properties: {
          webhook: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              url: { type: "string" },
              events: { type: "array", items: { type: "string" } },
              active: { type: "boolean" },
              createdAt: { type: "number" },
              lastDeliveryAt: { type: ["number", "null"] },
              failures: { type: "number" },
              lastError: { type: ["string", "null"] },
            },
          },
          deliveries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                event: { type: "string" },
                status: { type: "string" },
                ts: { type: "number" },
                latencyMs: { type: "number" },
              },
            },
          },
        },
      },
      WebhookListResponse: {
        type: "object",
        properties: {
          webhooks: {
            type: "array",
            items: { $ref: "#/components/schemas/WebhookResponse" },
          },
        },
      },
    },
  },
};
