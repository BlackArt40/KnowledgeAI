// 第 0 批止血：机器人绑定的读/改/删都必须校验 API Key scope。
// 创建入口（POST）早已要求 kb:write，但 GET 列表、PATCH、DELETE 完全没有校验：
// 一把只带 chat:read 的 key 就能列出、改名、甚至删除租户内的机器人。
import { beforeEach, describe, expect, it } from "vitest";
import { GET as botListGET } from "@/app/api/integrations/bot/route";
import { PATCH as botPATCH, DELETE as botDELETE } from "@/app/api/integrations/bot/[id]/route";
import { createKey } from "@/lib/apikeys/store";
import { createBotBinding, getBotBinding, resetBotStore } from "@/lib/integrations/bots";
import { createToken } from "@/lib/auth/session";
import { findUserByEmail, seed as seedUsers } from "@/lib/auth/store";

const STORE_KEYS = [
  "__KAI_USER_STORE__",
  "__KAI_WORKSPACE_STORE__",
  "__KAI_APIKEY_STORE__",
  "__KAI_BOT_STORE__",
  "__KAI_AUDIT_STORE__",
] as const;

const OWNER_ID = "usr_owner";

beforeEach(() => {
  for (const k of STORE_KEYS) delete (globalThis as Record<string, unknown>)[k];
  resetBotStore();
  seedUsers();
});

async function seedBot(): Promise<string> {
  const created = await createBotBinding({
    user: {
      id: OWNER_ID,
      email: "owner@knowledgeai.dev",
      name: "张明（Owner）",
      role: "owner",
      workspaceId: "ws_default",
    },
    name: "财务机器人",
    platform: "slack",
    kbId: "kb_1",
    kbName: "财务报告",
  });
  return created!.binding.id;
}

function keyToken(scopes: string[]): string {
  return createKey("测试密钥", scopes, OWNER_ID).secret;
}

function botRequest(token: string, method: string, path: string, body?: unknown): Request {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const botParams = (id: string) => ({ params: Promise.resolve({ id }) });

describe("机器人绑定的 API Key scope 校验", () => {
  it("PATCH：缺少 kb:write 的 key 403（并回传所需 scope）", async () => {
    const botId = await seedBot();
    const res = await botPATCH(
      botRequest(keyToken(["kb:read"]), "PATCH", `/api/integrations/bot/${botId}`, { name: "改名" }),
      botParams(botId)
    );

    expect(res.status).toBe(403);
    expect(res.headers.get("X-KAI-Required-Scope")).toBe("kb:write");
    expect(getBotBinding(botId)?.name).toBe("财务机器人");
  });

  it("PATCH：带 kb:write 的 key 可以改名", async () => {
    const botId = await seedBot();
    const res = await botPATCH(
      botRequest(keyToken(["kb:write"]), "PATCH", `/api/integrations/bot/${botId}`, { name: "改名" }),
      botParams(botId)
    );

    expect(res.status).toBe(200);
    expect(getBotBinding(botId)?.name).toBe("改名");
  });

  it("DELETE：缺少 kb:write 的 key 403，绑定仍然存在；带 scope 才能删除", async () => {
    const botId = await seedBot();

    const denied = await botDELETE(botRequest(keyToken(["kb:read"]), "DELETE", `/api/integrations/bot/${botId}`), botParams(botId));
    expect(denied.status).toBe(403);
    expect(getBotBinding(botId)).toBeTruthy();

    const ok = await botDELETE(botRequest(keyToken(["kb:write"]), "DELETE", `/api/integrations/bot/${botId}`), botParams(botId));
    expect(ok.status).toBe(200);
    expect(getBotBinding(botId)).toBeUndefined();
  });

  it("GET 列表：缺少 kb:read 的 key 403；带 kb:read 返回本租户绑定", async () => {
    const botId = await seedBot();

    const denied = await botListGET(botRequest(keyToken(["chat:read"]), "GET", "/api/integrations/bot"));
    expect(denied.status).toBe(403);

    const ok = await botListGET(botRequest(keyToken(["kb:read"]), "GET", "/api/integrations/bot"));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { bots: { id: string }[] };
    expect(body.bots.map((b) => b.id)).toContain(botId);
  });

  it("JWT 会话不受 scope 闸门影响（路由自身 RBAC 兜底）", async () => {
    const botId = await seedBot();
    const owner = findUserByEmail("owner@knowledgeai.dev")!;
    const jwt = await createToken({ id: owner.id, email: owner.email, name: owner.name, role: owner.role }, 60);

    const res = await botPATCH(
      new Request(`http://localhost/api/integrations/bot/${botId}`, {
        method: "PATCH",
        headers: { cookie: `kai-token=${jwt}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "会话改名" }),
      }),
      botParams(botId)
    );

    expect(res.status).toBe(200);
    expect(getBotBinding(botId)?.name).toBe("会话改名");
  });
});
