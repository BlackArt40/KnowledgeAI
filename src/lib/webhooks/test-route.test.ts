// Security scan regression: POST /api/webhooks/[id]/test lacked the viewer
// role check used by the other webhook routes, so a read-only viewer could
// trigger test deliveries.

import { beforeEach, describe, expect, it, vi } from "vitest";

const M = vi.hoisted(() => ({
  getRequestUser: vi.fn(),
  requireApiKeyScope: vi.fn(),
  getWebhookSubscription: vi.fn(),
  auditWebhook: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ getRequestUser: M.getRequestUser }));
vi.mock("@/lib/apikeys/scopes", () => ({ requireApiKeyScope: M.requireApiKeyScope }));
vi.mock("@/lib/webhooks/store", () => ({
  getWebhookSubscription: M.getWebhookSubscription,
  auditWebhook: M.auditWebhook,
}));
vi.mock("@/lib/queue", () => ({ enqueue: M.enqueue }));

import { POST } from "@/app/api/webhooks/[id]/test/route";

const ctx = { params: Promise.resolve({ id: "whk_1" }) };

function req(): Request {
  return new Request("http://localhost/api/webhooks/whk_1/test", { method: "POST" });
}

beforeEach(() => {
  vi.clearAllMocks();
  M.requireApiKeyScope.mockResolvedValue({ key: null, error: null });
  M.getWebhookSubscription.mockReturnValue({
    id: "whk_1",
    workspaceId: "ws_default",
    active: true,
  });
  M.enqueue.mockResolvedValue(undefined);
  M.getRequestUser.mockResolvedValue({
    id: "usr_1",
    email: "u@example.dev",
    name: "User",
    role: "editor",
    workspaceId: "ws_default",
  });
});

describe("POST /api/webhooks/[id]/test 角色校验", () => {
  it("viewer 不能触发测试投递", async () => {
    M.getRequestUser.mockResolvedValue({
      id: "usr_viewer",
      email: "v@example.dev",
      name: "Viewer",
      role: "viewer",
      workspaceId: "ws_default",
    });

    const res = await POST(req(), ctx);
    expect(res.status).toBe(403);
    expect(M.enqueue).not.toHaveBeenCalled();
    expect(M.auditWebhook).not.toHaveBeenCalled();
  });

  it("editor 可触发测试投递", async () => {
    const res = await POST(req(), ctx);
    expect(res.status).toBe(200);
    expect(M.enqueue).toHaveBeenCalledWith("webhook-deliver", expect.objectContaining({ subscriptionId: "whk_1" }));
  });
});
