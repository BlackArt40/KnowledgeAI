// Security scan regression: PATCH/DELETE /api/integrations/bot/[id] only checked
// workspace membership - a read-only viewer or a key without kb:write scope
// could disable/delete bot bindings.

import { beforeEach, describe, expect, it, vi } from "vitest";

const M = vi.hoisted(() => ({
  getRequestUser: vi.fn(),
  requireApiKeyScope: vi.fn(),
  getBotBinding: vi.fn(),
  updateBotBinding: vi.fn(),
  deleteBotBinding: vi.fn(),
  auditBot: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ getRequestUser: M.getRequestUser }));
vi.mock("@/lib/apikeys/scopes", () => ({ requireApiKeyScope: M.requireApiKeyScope }));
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
  M.requireApiKeyScope.mockResolvedValue({ key: null, error: null });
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
  M.getRequestUser.mockResolvedValue(user("editor"));
});

describe("/api/integrations/bot/[id] 写权限校验", () => {
  it("viewer 会话不能 PATCH/DELETE 机器人绑定", async () => {
    M.getRequestUser.mockResolvedValue(user("viewer"));

    const patchRes = await PATCH(patchReq(), ctx);
    const deleteRes = await DELETE(deleteReq(), ctx);

    expect(patchRes.status).toBe(403);
    expect(deleteRes.status).toBe(403);
    expect(M.requireApiKeyScope).toHaveBeenCalledWith(expect.any(Request), "kb:write");
    expect(M.updateBotBinding).not.toHaveBeenCalled();
    expect(M.deleteBotBinding).not.toHaveBeenCalled();
  });

  it("API Key 缺少 kb:write scope 时短路返回 403", async () => {
    M.requireApiKeyScope.mockResolvedValue({
      key: null,
      error: Response.json({ error: "缺少 scope", code: "forbidden" }, { status: 403 }),
    });

    const res = await PATCH(patchReq(), ctx);

    expect(res.status).toBe(403);
    expect(M.getRequestUser).not.toHaveBeenCalled();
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
