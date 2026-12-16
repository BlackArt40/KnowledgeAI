// P1: bot binding mutations (PATCH/DELETE) require the write scope for API
// keys AND owner/admin role for the caller. A viewer JWT bypasses the API-key
// scope check, so it must be stopped by the separate role gate.
import { beforeEach, describe, expect, it } from "vitest";

import { DELETE as botDELETE, PATCH as botPATCH } from "@/app/api/integrations/bot/[id]/route";
import { createKey } from "@/lib/apikeys/store";
import { seed as seedUsers } from "@/lib/auth/store";
import { createToken } from "@/lib/auth/session";
import { createBotBinding, getBotBinding, resetBotStore } from "@/lib/integrations/bots";
import { createWorkspace } from "@/lib/workspace/store";
import type { Role } from "@/lib/team/types";

const OWNER = { id: "usr_owner", email: "owner@knowledgeai.dev", name: "张明（Owner）", role: "owner" as Role };
const ADMIN = { id: "usr_admin", email: "admin@knowledgeai.dev", name: "李芳（Admin）", role: "admin" as Role };
const EDITOR = { id: "usr_editor", email: "editor@knowledgeai.dev", name: "王浩（Editor）", role: "editor" as Role };
const VIEWER = { id: "usr_viewer", email: "viewer@knowledgeai.dev", name: "赵琳（Viewer）", role: "viewer" as Role };

const STORE_KEYS = [
  "__KAI_USER_STORE__",
  "__KAI_WORKSPACE_STORE__",
  "__KAI_TEAM_STORE__",
  "__KAI_AUDIT_STORE__",
  "__KAI_APIKEY_STORE__",
] as const;

beforeEach(() => {
  for (const key of STORE_KEYS) delete (globalThis as Record<string, unknown>)[key];
  resetBotStore();
  seedUsers();
});

async function cookieFor(user: typeof OWNER, workspaceId?: string): Promise<string> {
  const token = await createToken(
    { id: user.id, email: user.email, name: user.name, role: user.role },
    60
  );
  const wsCookie = workspaceId ? `; kai-workspace=${workspaceId}` : "";
  return `kai-token=${token}${wsCookie}`;
}

async function makeBot(user = OWNER): Promise<string> {
  const created = await createBotBinding({
    user: { ...user, workspaceId: "ws_default" },
    name: "测试机器人",
    platform: "test",
    kbId: "kb_bot_test",
  });
  if (!created) throw new Error("bot fixture missing");
  return created.binding.id;
}

function patchReq(cookie: string | null, body: unknown = { name: "改名" }, bearer?: string): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return new Request("http://localhost/api/integrations/bot/bot_x", {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

function deleteReq(cookie: string | null, bearer?: string): Request {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return new Request("http://localhost/api/integrations/bot/bot_x", { method: "DELETE", headers });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("/api/integrations/bot/[id] 权限闸门", () => {
  it("viewer / editor 的 JWT 不能修改或删除本租户机器人", async () => {
    const id = await makeBot();
    for (const user of [VIEWER, EDITOR]) {
      const cookie = await cookieFor(user);
      const patched = await botPATCH(patchReq(cookie), params(id));
      expect(patched!.status).toBe(403);
      const deleted = await botDELETE(deleteReq(cookie), params(id));
      expect(deleted!.status).toBe(403);
    }
    // 机器人未被修改或删除
    expect(getBotBinding(id)?.name).toBe("测试机器人");
  });

  it("admin / owner 可以改名并删除", async () => {
    const id = await makeBot();
    const admin = await cookieFor(ADMIN);
    const patched = await botPATCH(patchReq(admin, { name: "新名字" }), params(id));
    expect(patched!.status).toBe(200);
    expect(getBotBinding(id)?.name).toBe("新名字");

    const owner = await cookieFor(OWNER);
    const deleted = await botDELETE(deleteReq(owner), params(id));
    expect(deleted!.status).toBe(200);
    expect(getBotBinding(id)).toBeUndefined();
  });

  it("其他租户的 admin 看到 404（不泄漏机器人存在性）", async () => {
    const id = await makeBot();
    const foreign = createWorkspace({
      name: "外部租户",
      ownerId: ADMIN.id,
      ownerEmail: ADMIN.email,
      ownerName: ADMIN.name,
    });
    const cookie = await cookieFor(ADMIN, foreign.id);
    const patched = await botPATCH(patchReq(cookie, { active: false }), params(id));
    expect(patched!.status).toBe(404);
    const deleted = await botDELETE(deleteReq(cookie), params(id));
    expect(deleted!.status).toBe(404);
    expect(getBotBinding(id)?.active).toBe(true);
  });

  it("API Key 缺少 kb:write scope 时 403；带 scope 且为 owner 时放行", async () => {
    const id = await makeBot();
    const noScope = createKey("无写权限", [], OWNER.id);
    const denied = await botPATCH(patchReq(null, { name: "x" }, noScope.secret), params(id));
    expect(denied!.status).toBe(403);
    expect(denied!.headers.get("X-KAI-Required-Scope")).toBe("kb:write");

    const withScope = createKey("可写", ["kb:write"], OWNER.id);
    const allowed = await botPATCH(patchReq(null, { name: "api-key 改名" }, withScope.secret), params(id));
    expect(allowed!.status).toBe(200);
    expect(getBotBinding(id)?.name).toBe("api-key 改名");
  });

  it("未登录 401", async () => {
    const id = await makeBot();
    expect((await botPATCH(patchReq(null, { name: "x" }), params(id)))!.status).toBe(401);
    expect((await botDELETE(deleteReq(null), params(id)))!.status).toBe(401);
  });
});
