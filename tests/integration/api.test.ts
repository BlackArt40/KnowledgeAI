// 接口集成测试（迁移自 tests/api/api-test.mjs，C4 统一为 Vitest + TS）。
// 通过 HTTP 打 KAI_TEST_BASE（默认 http://localhost:3000）的生产 Next 服务。
// 冻结 SSE 事件名（AGENTS.md）：chat = sources/token/done/error，agent = init/step/done/error/end。

import { beforeAll, describe, expect, it } from "vitest";

import { login, postSse, rawApi, req, setDefaultCookie, sleep } from "./helpers";

const OWNER_EMAIL = "owner@knowledgeai.dev";

let kbId = "";

beforeAll(async () => {
  const owner = await login(OWNER_EMAIL);
  setDefaultCookie(owner.cookie);
  const list = await req<{ kbs?: Array<{ id: string }> }>("GET", "/api/knowledge-base");
  expect(list.status).toBe(200);
  expect(Array.isArray(list.data.kbs)).toBe(true);
  kbId = list.data.kbs?.[0]?.id ?? "";
  expect(kbId).toBeTruthy();
});

describe("认证与会话", () => {
  it("未登录用户访问 /api/auth/me 返回 401 且 user=null", async () => {
    const res = await rawApi("/api/auth/me");
    const body = (await res.json().catch(() => ({}))) as { user?: unknown };
    expect(res.status).toBe(401);
    expect(body.user).toBeNull();
  });

  it("demo owner 登录成功且 /api/auth/me 返回当前用户", async () => {
    const session = await login(OWNER_EMAIL);
    expect(session.token).toBeTruthy();
    const me = await req<{ user?: { id?: string; email?: string } }>("GET", "/api/auth/me", undefined, {
      cookie: session.cookie,
    });
    expect(me.status).toBe(200);
    expect(me.data.user?.id).toBeTruthy();
    expect(me.data.user?.email).toBe(OWNER_EMAIL);
  });

  it("未登录访问受保护 KB 接口返回 401", async () => {
    const res = await rawApi(`/api/knowledge-base`);
    expect(res.status).toBe(401);
  });
});

describe("知识库 CRUD / RBAC / 隔离", () => {
  it("KB 列表返回数组", async () => {
    const r = await req<{ kbs: unknown[] }>("GET", "/api/knowledge-base");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.kbs)).toBe(true);
  });

  it("KB 详情返回 kb.id", async () => {
    const r = await req<{ kb?: { id?: string; name?: string } }>("GET", `/api/knowledge-base/${kbId}`);
    expect(r.status).toBe(200);
    expect(r.data.kb?.id).toBe(kbId);
  });

  it("KB 文档状态接口返回 200 或 404", async () => {
    const r = await req("GET", `/api/knowledge-base/${kbId}/documents/${kbId}`);
    expect([200, 404]).toContain(r.status);
  });

  it("新建 KB 落库 desc 字段、viewer 建库被拒、删除后清理", async () => {
    const created = await req<{ kb?: { id?: string; desc?: string } }>("POST", "/api/knowledge-base", {
      name: "接口测试知识库",
      desc: "接口测试创建",
    });
    expect(created.status).toBe(201);
    const createdKbId = created.data.kb?.id;
    expect(createdKbId).toBeTruthy();

    const detail = await req<{ kb?: { desc?: string } }>("GET", `/api/knowledge-base/${createdKbId}`);
    expect(detail.status).toBe(200);
    expect(detail.data.kb?.desc).toBe("接口测试创建");

    const viewer = await login("viewer@knowledgeai.dev");
    const viewerCreate = await req("POST", "/api/knowledge-base", { name: "viewer-should-be-rejected" }, {
      cookie: viewer.cookie,
    });
    expect(viewerCreate.status).toBe(403);

    // 跨库归属隔离：viewer 不能删除 owner 创建的私有库
    const viewerDelete = await req("DELETE", `/api/knowledge-base/${createdKbId}`, undefined, {
      cookie: viewer.cookie,
    });
    expect([403, 404]).toContain(viewerDelete.status);

    const cleanup = await req<{ ok?: boolean }>("DELETE", `/api/knowledge-base/${createdKbId}`);
    expect(cleanup.status).toBe(200);
    expect(cleanup.data.ok).toBe(true);
  });

  it("访问不存在的 KB 返回 404", async () => {
    const r = await req("GET", "/api/knowledge-base/nonexistent");
    expect(r.status).toBe(404);
  });
});

describe("Chat 与会话 SSE 契约", () => {
  it("会话列表接口返回 200", async () => {
    const r = await req<{ conversations?: unknown[] }>("GET", `/api/chat/conversations?kbId=${kbId}`);
    expect(r.status).toBe(200);
  });

  it("Chat SSE 流式返回 token 与 done，事件名不超出冻结集合", async () => {
    const res = await postSse("/api/chat", { kbId, query: "产品有哪些功能" });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain("text/event-stream");
    const types = res.frames.map((f) => f.type).filter(Boolean) as string[];
    expect(types.length).toBeGreaterThan(0);
    for (const t of types) expect(["sources", "token", "done", "error"]).toContain(t);
    expect(types).toContain("token");
    expect(types).toContain("done");
  });

  it("多模态图片混合提问（demo OCR 路径）返回 SSE done", async () => {
    const imgB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const res = await postSse("/api/chat", {
      kbId,
      query: "这张图片是什么？",
      images: [{ mime: "image/png", data: imgB64 }],
    });
    expect(res.status).toBe(200);
    expect(res.frames.some((f) => f.type === "done")).toBe(true);
  });
});

describe("Agent 任务 / SSE / 公开报告分享", () => {
  it("Agent 任务列表返回 tasks 数组", async () => {
    const r = await req<{ tasks: unknown[] }>("GET", "/api/agent/tasks");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.tasks)).toBe(true);
  });

  it("Agent SSE、任务完成、公开分享开关与任务删除全流程", async () => {
    const run = await postSse("/api/agent/run", { topic: "AI发展趋势", kbId, outputFormat: "report" });
    expect(run.status).toBe(200);
    expect(run.contentType).toContain("text/event-stream");
    const types = run.frames.map((f) => f.type).filter(Boolean) as string[];
    for (const t of types) expect(["init", "step", "done", "error", "end"]).toContain(t);
    expect(types).not.toContain("error");
    expect(types).toContain("init");
    expect(types).toContain("step");

    const initFrame = run.frames.find((f) => f.type === "init" && typeof f.taskId === "string");
    const taskId = (initFrame?.taskId as string | undefined) ?? run.text.match(/"taskId"\s*:\s*"([^"]+)"/)?.[1];
    expect(taskId).toBeTruthy();

    let agentStatus = "";
    for (let i = 0; i < 30; i++) {
      const task = await req<{ task?: { status?: string } }>("GET", `/api/agent/tasks/${taskId}`);
      agentStatus = task.data.task?.status ?? "";
      if (agentStatus === "done" || agentStatus === "failed") break;
      await sleep(500);
    }
    expect(agentStatus).toBe("done");

    const anonUnshared = await rawApi(`/api/agent/public/${taskId}`);
    const unsharedBody = (await anonUnshared.json().catch(() => ({}))) as { code?: string };
    expect(anonUnshared.status).toBe(403);
    expect(unsharedBody.code).toBe("disabled");

    const shareOn = await req<{ shareConfig?: { enabled?: boolean } }>(
      "PUT",
      `/api/agent/tasks/${taskId}/share`,
      { enabled: true },
    );
    expect(shareOn.status).toBe(200);
    expect(shareOn.data.shareConfig?.enabled).toBe(true);

    const anonShared = await rawApi(`/api/agent/public/${taskId}`);
    const sharedBody = (await anonShared.json().catch(() => ({}))) as { report?: unknown };
    expect(anonShared.status).toBe(200);
    expect(typeof sharedBody.report).toBe("string");

    const del = await req("DELETE", `/api/agent/tasks/${taskId}`);
    expect(del.status).toBe(200);
  });
});

describe("团队与工作区", () => {
  it("团队详情返回 team.name", async () => {
    const r = await req<{ team?: { name?: string } }>("GET", "/api/team");
    expect(r.status).toBe(200);
    expect(r.data.team?.name).toBeTruthy();
  });

  it("审计日志返回 audit 数组", async () => {
    const r = await req<{ audit: unknown[] }>("GET", "/api/team/audit");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.audit)).toBe(true);
  });

  it("团队活动流返回 items 数组", async () => {
    const r = await req<{ items: unknown[] }>("GET", "/api/team/activity");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.items)).toBe(true);
  });

  it("工作区列表返回 workspaces 数组", async () => {
    const r = await req<{ workspaces: Array<{ id: string; memberCount: number }> }>("GET", "/api/workspaces");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.workspaces)).toBe(true);
    expect(r.data.workspaces.length).toBeGreaterThan(0);
  });

  it("用量计量返回 usage", async () => {
    const r = await req<{ usage?: { qaUsed?: number } }>("GET", "/api/usage");
    expect(r.status).toBe(200);
    expect(r.data.usage).toBeTruthy();
  });
});

describe("API Keys 与 scope 强制", () => {
  it("密钥列表 / 创建 / 禁用 / 启用 / 删除 / 调用日志全生命周期", async () => {
    const list = await req<{ keys: unknown[] }>("GET", "/api/api-keys");
    expect(list.status).toBe(200);
    expect(Array.isArray(list.data.keys)).toBe(true);

    const created = await req<{ key?: { id?: string; secret?: string; prefix?: string } }>(
      "POST",
      "/api/api-keys",
      { name: "接口测试密钥", scopes: ["kb:read", "chat:read"] },
    );
    expect(created.status).toBe(201);
    expect(created.data.key?.secret).toBeTruthy();
    const keyId = created.data.key?.id;
    expect(keyId).toBeTruthy();

    const disabled = await req<{ key?: { status?: string } }>("PATCH", `/api/api-keys/${keyId}`, {
      status: "disabled",
    });
    expect(disabled.status).toBe(200);
    expect(disabled.data.key?.status).toBe("disabled");

    const enabled = await req<{ key?: { status?: string } }>("PATCH", `/api/api-keys/${keyId}`, {
      status: "active",
    });
    expect(enabled.status).toBe(200);
    expect(enabled.data.key?.status).toBe("active");

    const deleted = await req<{ ok?: boolean }>("DELETE", `/api/api-keys/${keyId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.data.ok).toBe(true);

    const logs = await req<{ logs: unknown[] }>("GET", "/api/api-keys/logs");
    expect(logs.status).toBe(200);
    expect(Array.isArray(logs.data.logs)).toBe(true);
  });

  it("API Key scope 强制：可 kb:read / auth/me，不能管理密钥、访问 team 或 agent:run", async () => {
    const created = await req<{ key?: { id?: string; secret?: string } }>("POST", "/api/api-keys", {
      name: "itest-scope",
      scopes: ["kb:read", "chat:read"],
    });
    expect(created.status).toBe(201);
    const keyId = created.data.key?.id;
    const secret = created.data.key?.secret;
    expect(keyId).toBeTruthy();
    expect(secret).toBeTruthy();

    try {
      const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };

      const kbList = await rawApi(`/api/knowledge-base`, { headers });
      expect(kbList.status).toBe(200);

      const keyCreate = await rawApi(`/api/api-keys`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "must-not-escalate", scopes: ["kb:write"] }),
      });
      expect(keyCreate.status).toBe(401);

      const team = await rawApi(`/api/team`, { headers });
      expect(team.status).toBe(401);

      const me = await rawApi(`/api/auth/me`, { headers });
      const meBody = (await me.json().catch(() => ({}))) as { user?: { id?: string } };
      expect(me.status).toBe(200);
      expect(meBody.user?.id).toBe("usr_owner");

      const agent = await rawApi(`/api/agent/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ topic: "x" }),
      });
      expect(agent.status).toBe(403);
    } finally {
      if (keyId) {
        const del = await req("DELETE", `/api/api-keys/${keyId}`);
        expect(del.status).toBe(200);
      }
    }
  });
});

describe("安全与隐私（2FA / 会话 / GDPR）", () => {
  it("安全总览返回 twoFactor 与 sessions", async () => {
    const r = await req<{ twoFactor?: unknown; sessions: unknown[] }>("GET", "/api/security");
    expect(r.status).toBe(200);
    expect(r.data.twoFactor).toBeTruthy();
    expect(Array.isArray(r.data.sessions)).toBe(true);
  });

  it("2FA 关闭无验证码被拦，enroll 返回 secret 与二维码", async () => {
    const disable = await req<{ error?: string }>("POST", "/api/security/2fa", { action: "disable" });
    expect(disable.status).toBe(400);
    expect(disable.data.error).toBeTruthy();

    const enroll = await req<{ secret?: string; qrCodeDataUrl?: string }>("POST", "/api/security/2fa", {
      action: "enroll",
    });
    expect(enroll.status).toBe(200);
    expect(enroll.data.secret).toBeTruthy();
    expect(enroll.data.qrCodeDataUrl?.startsWith("data:image/")).toBe(true);
  });

  it("撤销非当前会话返回更新后的会话列表", async () => {
    // 额外登录一次产生独立会话并触发登记，确保存在非 current 会话可撤销
    const extra = await login(OWNER_EMAIL);
    await req("GET", "/api/security", undefined, { cookie: extra.cookie });
    const overview = await req<{ sessions: Array<{ id: string; current: boolean }> }>("GET", "/api/security");
    expect(overview.status).toBe(200);
    const nonCurrent = overview.data.sessions.find((s) => !s.current);
    expect(nonCurrent?.id).toBeTruthy();
    if (nonCurrent) {
      const revoked = await req<{ sessions: unknown[] }>(
        "DELETE",
        `/api/security/sessions/${nonCurrent.id}`,
      );
      expect(revoked.status).toBe(200);
      expect(Array.isArray(revoked.data.sessions)).toBe(true);
      expect(revoked.data.sessions.some((s) => (s as { id: string }).id === nonCurrent.id)).toBe(false);
    }
  });

  it("更新隐私设置与 GDPR 数据导出", async () => {
    const privacy = await req<{ privacy?: { trainingOptIn?: boolean } }>(
      "PATCH",
      "/api/security/privacy",
      { trainingOptIn: true },
    );
    expect(privacy.status).toBe(200);
    expect(privacy.data.privacy?.trainingOptIn).toBe(true);

    const exported = await req<{ exportedAt?: string }>("GET", "/api/security/export");
    expect(exported.status).toBe(200);
    expect(exported.data.exportedAt).toBeTruthy();
  });
});

describe("管理后台", () => {
  it("系统总览与用户列表", async () => {
    const overview = await req<{ stats?: { totalUsers?: number } }>("GET", "/api/admin");
    expect(overview.status).toBe(200);
    expect(overview.data.stats).toBeTruthy();

    const users = await req<{ users: unknown[] }>("GET", "/api/admin/users");
    expect(users.status).toBe(200);
    expect(Array.isArray(users.data.users)).toBe(true);
  });

  it("封禁 / 解封非 owner 用户并恢复状态", async () => {
    const users = await req<{ users: Array<{ id: string; email: string }> }>("GET", "/api/admin/users");
    const target =
      users.data.users.find((u) => u.email === "viewer@knowledgeai.dev") ??
      users.data.users.find((u) => u.id !== "usr_owner");
    expect(target?.id).toBeTruthy();
    if (!target) return;

    const banned = await req<{ user?: { status?: string } }>("PATCH", `/api/admin/users/${target.id}`, {
      status: "banned",
    });
    expect(banned.status).toBe(200);
    expect(banned.data.user?.status).toBe("banned");

    const active = await req<{ user?: { status?: string } }>("PATCH", `/api/admin/users/${target.id}`, {
      status: "active",
    });
    expect(active.status).toBe(200);
    expect(active.data.user?.status).toBe("active");
  });

  it("KB 监控与系统配置（rateLimit 环境变量受控）", async () => {
    const kbs = await req<{ kbs: unknown[] }>("GET", "/api/admin/kbs");
    expect(kbs.status).toBe(200);
    expect(Array.isArray(kbs.data.kbs)).toBe(true);

    const config = await req<{ defaultModel?: string; providers?: unknown[] }>("GET", "/api/admin/config");
    expect(config.status).toBe(200);
    expect(config.data.defaultModel).toBeTruthy();

    const patched = await req<{ config?: { rateLimitEnvControlled?: boolean; rateLimitPerMin?: number } }>(
      "PATCH",
      "/api/admin/config",
      { rateLimitPerMin: 100 },
    );
    expect(patched.status).toBe(200);
    expect(patched.data.config?.rateLimitEnvControlled).toBe(true);
    expect(typeof patched.data.config?.rateLimitPerMin).toBe("number");
  });
});

describe("错误码与参数校验", () => {
  it("API Key 缺参返回 400，删除不存在密钥返回 404", async () => {
    const badCreate = await req("POST", "/api/api-keys", {});
    expect(badCreate.status).toBe(400);
    const badDelete = await req("DELETE", "/api/api-keys/nonexistent");
    expect(badDelete.status).toBe(404);
  });
});

describe("OpenAPI 与单 API 面", () => {
  it("/api/openapi.json 返回 3.0.3 规范且含足够路径", async () => {
    const r = await req<{ openapi?: string; paths?: Record<string, unknown> }>("GET", "/api/openapi.json");
    expect(r.status).toBe(200);
    expect(r.data.openapi).toBe("3.0.3");
    expect(Object.keys(r.data.paths ?? {}).length).toBeGreaterThanOrEqual(7);
  });

  it("单面路径 /api/knowledge-base 与 /api/auth/me 一致可用", async () => {
    const me = await req<{ user?: { id?: string } }>("GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.data.user?.id).toBeTruthy();
    const kbs = await req<{ kbs: unknown[] }>("GET", "/api/knowledge-base");
    expect(kbs.status).toBe(200);
    expect(Array.isArray(kbs.data.kbs)).toBe(true);
  });
});

describe("Webhook", () => {
  it("创建 / 列表 / 非法 URL 拒绝 / 删除 Webhook", async () => {
    const created = await req<{ webhook?: { id?: string } }>("POST", "/api/webhooks", {
      name: "itest",
      url: "https://example.com/hook",
      events: ["kb.ready"],
    });
    expect(created.status).toBe(201);
    const whId = created.data.webhook?.id;
    expect(whId).toBeTruthy();

    try {
      const list = await req<{ webhooks: unknown[] }>("GET", "/api/webhooks");
      expect(list.status).toBe(200);
      expect(Array.isArray(list.data.webhooks)).toBe(true);

      const bad = await req("POST", "/api/webhooks", {
        name: "bad",
        url: "ftp://x",
        events: ["kb.ready"],
      });
      expect(bad.status).toBe(400);
    } finally {
      if (whId) {
        const del = await req("DELETE", `/api/webhooks/${whId}`);
        expect(del.status).toBe(200);
      }
    }
  });
});

describe("知识图谱", () => {
  it("图谱数据与实体搜索返回数组", async () => {
    const graph = await req<{ nodes: unknown[]; edges: unknown[] }>(
      "GET",
      `/api/knowledge-base/${kbId}/graph`,
    );
    expect(graph.status).toBe(200);
    expect(Array.isArray(graph.data.nodes)).toBe(true);
    expect(Array.isArray(graph.data.edges)).toBe(true);

    const search = await req<{ entities: unknown[] }>(
      "GET",
      `/api/knowledge-base/${kbId}/graph/search?q=${encodeURIComponent("产品")}`,
    );
    expect(search.status).toBe(200);
    expect(Array.isArray(search.data.entities)).toBe(true);
  });

  it("不存在 KB 的图谱返回 404", async () => {
    const r = await req("GET", "/api/knowledge-base/nonexistent/graph");
    expect(r.status).toBe(404);
  });
});
