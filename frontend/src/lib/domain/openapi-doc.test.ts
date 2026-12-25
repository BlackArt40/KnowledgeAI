import { describe, expect, it } from "vitest";
import { buildCodeSample, derefSchema, parseOpenApiDocs, sampleFromSchema } from "./openapi-doc";

const fixtureSpec = {
  openapi: "3.0.3",
  info: { version: "v1" },
  tags: [
    { name: "Knowledge Bases", description: "KB management" },
    { name: "Chat", description: "SSE chat" },
    { name: "Webhooks", description: "Hooks" },
  ],
  paths: {
    "/api/knowledge-base": {
      get: {
        tags: ["Knowledge Bases"],
        summary: "List KBs",
        description: "Visible KBs. Requires scope: kb:read.",
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { $ref: "#/components/schemas/List" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
      post: {
        tags: ["Knowledge Bases"],
        summary: "Create KB",
        description: "Create. scope: kb:write",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateKb" } } } },
        responses: {
          "201": {
            description: "created",
            content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
          },
        },
      },
    },
    "/api/chat": {
      post: {
        tags: ["Chat"],
        summary: "Ask (SSE)",
        description: "Ask questions, scope: chat:read",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["kbId", "query"],
                properties: {
                  kbId: { type: "string" },
                  query: { type: "string", description: "Question" },
                  webSearch: { type: "boolean", default: false, description: "Search web" },
                  extraA: { type: "string" },
                  extraB: { type: "string" },
                  extraC: { type: "string" },
                  images: { type: "array", items: { type: "object" } },
                },
              },
            },
          },
        },
        responses: { "200": { description: "SSE", content: { "text/event-stream": { schema: { type: "string" } } } } },
      },
    },
    "/api/webhooks/{id}": {
      get: {
        tags: ["Webhooks"],
        summary: "Get hook",
        parameters: [{ $ref: "#/components/parameters/HookId" }],
        responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } } },
      },
    },
  },
  components: {
    parameters: { HookId: { name: "id", in: "path", required: true, description: "Hook id", schema: { type: "string" } } },
    responses: {
      Unauthorized: { description: "Bad credentials", content: { "application/json": { schema: { $ref: "#/components/schemas/Err" } } } },
      BadRequest: { description: "Invalid body" },
      TooManyRequests: { description: "Slow down" },
    },
    schemas: {
      Err: { type: "object", properties: { error: { type: "string" } } },
      List: { type: "object", properties: { kbs: { type: "array", items: { $ref: "#/components/schemas/Kb" } } } },
      Kb: { type: "object", properties: { id: { type: "string" }, stats: { $ref: "#/components/schemas/Stats" } } },
      Stats: { type: "object", properties: { total: { type: "number" } } },
      CreateKb: { type: "object", required: ["name"], properties: { name: { type: "string" }, desc: { type: "string" } } },
    },
  },
};

describe("openapi-doc domain helpers", () => {
  it("dereferences nested refs with depth guard", () => {
    expect(derefSchema(fixtureSpec, { $ref: "#/components/schemas/Kb" })).toMatchObject({ type: "object" });
    expect(derefSchema(fixtureSpec, { $ref: "#/components/schemas/Stats" }).properties.total.type).toBe("number");
    expect(derefSchema(fixtureSpec, { $ref: "#/missing/nope" })).toEqual({});
  });

  it("parses groups in tag order, scopes, params and error rows", () => {
    const parsed = parseOpenApiDocs(fixtureSpec);
    expect(parsed.groups.map((g) => g.tag)).toEqual(["Knowledge Bases", "Chat", "Webhooks"]);
    const list = parsed.groups[0].endpoints.find((e) => e.method === "GET")!;
    expect(list.scope).toBe("kb:read");
    expect(list.sse).toBe(false);
    expect(JSON.parse(list.responseExample)).toHaveProperty("kbs");
    expect(list.responses.some((r) => r.code === "401" && r.description === "Bad credentials")).toBe(true);

    const create = parsed.groups[0].endpoints.find((e) => e.method === "POST")!;
    expect(create.hasBody).toBe(true);
    expect(create.bodyParams[0]).toMatchObject({ name: "name", required: true, typeLabel: "string" });

    const chat = parsed.groups[1].endpoints[0];
    expect(chat.sse).toBe(true);
    expect(chat.scope).toBe("chat:read");
    // 必选 2 项 + 可选标量最多 4 个，复杂 images 数组被省略
    expect(Object.keys(JSON.parse(chat.bodyExample))).toEqual(["kbId", "query", "webSearch", "extraA", "extraB", "extraC"]);
    expect(chat.responseExample).toContain('data: {"type":"token"');

    const hookGet = parsed.groups[2].endpoints[0];
    expect(hookGet.pathParams).toHaveLength(1);
    expect(hookGet.pathParams[0]).toMatchObject({ name: "id", required: true });
    expect(parsed.errorRows.map((r) => r.code)).toEqual(["400", "401", "429"]);
  });

  it("generates copyable cURL, JS and Python samples with user token and SSE parsing", () => {
    const parsed = parseOpenApiDocs(fixtureSpec);
    const chat = parsed.groups[1].endpoints[0];
    const curl = buildCodeSample(chat, "curl", "http://localhost:3000/", "kai_sk_live123", chat.bodyExample);
    expect(curl).toContain('curl -sN "http://localhost:3000/api/chat"');
    expect(curl).toContain('Authorization: Bearer kai_sk_live123');
    expect(curl).toContain("-d '");

    const js = buildCodeSample(chat, "javascript", "http://localhost:3000", "", chat.bodyExample);
    expect(js).toContain('"Authorization": "Bearer kai_sk_your_key_here"');
    expect(js).toContain("res.body.getReader()");
    expect(js).toContain('frame.replace(/^data:\\s*/, "")');
    expect(js).toContain("JSON.parse(json)");
    expect(js).toContain("console.log(event);");

    const py = buildCodeSample(chat, "python", "http://localhost:3000", "tok", chat.bodyExample);
    expect(py).toContain("stream=True");
    expect(py).toContain("json.loads(line[5:].strip())");
    expect(() => sampleFromSchema(fixtureSpec, { type: "object" })).not.toThrow();
  });

  it("generates non-SSE GET samples without body headers", () => {
    const parsed = parseOpenApiDocs(fixtureSpec);
    const list = parsed.groups[0].endpoints[0];
    const curl = buildCodeSample(list, "curl", "https://api.example.com", "k", "");
    expect(curl).not.toContain("Content-Type");
    expect(curl).not.toContain("-d '");
    const py = buildCodeSample(list, "python", "https://api.example.com", "k", "");
    expect(py).not.toContain("data=");
  });
});
