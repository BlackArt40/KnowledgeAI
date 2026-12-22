// Security scan regression: PATCH/DELETE /api/integrations/bot/[id] only checked
// workspace membership - a read-only viewer or a key without kb:write scope
// could disable/delete bot bindings.

import { beforeEach, describe, expect, it, vi } from "vitest";

const M = vi.hoisted(() => ({
  authorize: vi.fn(),
  getBotBinding: vi.fn(),
  updateBotBinding: vi.fn(),
  deleteBotBinding: vi.fn(),
  auditBot: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ authorize: M.authorize }));
vi.mock("@/lib/integrations/bots", () => ({
  getBotBinding: M.getBotBinding,
  updateBotBinding: M.updateBotBinding,
  deleteBotBinding: M.deleteBotBinding,
  auditBot: M.auditBot,
}));

import { DELETE, PATCH } from "@/app/api/integrations/bot/[id]/route";

const ctx = { params: Promise.resolve({ id: "bot_1" }) };

function patchReq(): Request {
  return new Request("http://localhost/api/integrations/bot/bot_1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ active: false }),
  });
}

function deleteReq(): Request {
  return new Request("http://localhost/api/integrations/bot/bot_1", { method: "DELETE" });
}

const user = (role: "owner" | "admin" | "editor" | "viewer") => ({
  id: "usr_1",
  email: "u@example.dev",
  name: "User",
  role,
  workspaceId: "ws_default",
});

beforeEach(() => {
  vi.clearAllMocks();
  M.getBotBinding.mockReturnValue({
    id: "bot_1",
    workspaceId: "ws_default",
    tokenHash: "hash",
    active: true,
  });
  M.updateBotBinding.mockImplementation((_id: string, patch: Record<string, unknown>) => ({
    id: "bot_1",
    workspaceId: "ws_default",
    tokenHash: "hash",
    active: true,
    ...patch,
  }));
  M.deleteBotBinding.mockResolvedValue(true);
  M.authorize.mockResolvedValue({ user: user("editor"), apiKey: null, error: null });
});

describe("/api/integrations/bot/[id] 写权限校验", () => {
  const authOptions = { allowApiKey: true, apiKeyScope: "kb:write", minRole: "editor" };

  it("viewer 会话不能 PATCH/DELETE 机器人绑定", async () => {
    M.authorize.mockResolvedValue({
      user: null,
      apiKey: null,
      error: Response.json({ error: "权限不足" }, { status: 403 }),
    });

    const patchRes = await PATCH(patchReq(), ctx);
    const deleteRes = await DELETE(deleteReq(), ctx);

    expect(patchRes.status).toBe(403);
    expect(deleteRes.status).toBe(403);
    expect(M.authorize).toHaveBeenCalledWith(expect.any(Request), authOptions);
    expect(M.updateBotBinding).not.toHaveBeenCalled();
    expect(M.deleteBotBinding).not.toHaveBeenCalled();
  });

  it("API Key 缺少 kb:write scope 时短路返回 403", async () => {
    M.authorize.mockResolvedValue({
      user: null,
      apiKey: null,
      error: Response.json({ error: "缺少 scope", code: "forbidden" }, { status: 403 }),
    });

    const res = await PATCH(patchReq(), ctx);

    expect(res.status).toBe(403);
    expect(M.authorize).toHaveBeenCalledWith(expect.any(Request), authOptions);
    expect(M.updateBotBinding).not.toHaveBeenCalled();
  });

  it("editor 可以 PATCH 与 DELETE", async () => {
    const patchRes = await PATCH(patchReq(), ctx);
    expect(patchRes.status).toBe(200);
    expect(M.updateBotBinding).toHaveBeenCalledWith("bot_1", { active: false });

    const deleteRes = await DELETE(deleteReq(), ctx);
    expect(deleteRes.status).toBe(200);
    expect(M.deleteBotBinding).toHaveBeenCalledWith("bot_1");
  });
});
