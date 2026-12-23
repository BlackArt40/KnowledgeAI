// Security scan regression: the OAuth bridge accepted `cb=/\evil.com`
// (backslash passes `startsWith("/")`, WHATWG URL treats it as `//evil.com`)
// and redirected authenticated users off-origin.

import { beforeEach, describe, expect, it, vi } from "vitest";

const M = vi.hoisted(() => ({
  getToken: vi.fn(),
  getRequestUser: vi.fn(),
  upsertOauthUser: vi.fn(),
  linkOauthToUser: vi.fn(),
  addSession: vi.fn(),
  recordLogin: vi.fn(),
  recordAudit: vi.fn(),
  notify: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("next-auth/jwt", () => ({ getToken: M.getToken }));
vi.mock("@/lib/secrets", () => ({ getAuthSecret: () => "test-secret" }));
vi.mock("@/lib/auth/session", () => ({ createToken: vi.fn(async () => "new-token") }));
vi.mock("@/lib/auth/store", () => ({ getUserById: vi.fn(() => null) }));
vi.mock("@/lib/auth/oauth-link", () => ({
  upsertOauthUser: M.upsertOauthUser,
  linkOauthToUser: M.linkOauthToUser,
}));
vi.mock("@/lib/auth/guard", () => ({ getRequestUser: M.getRequestUser }));
vi.mock("@/lib/security/store", () => ({
  addSession: M.addSession,
  recordLogin: M.recordLogin,
}));
vi.mock("@/lib/security/ua", () => ({
  clientInfoFromRequest: () => ({ device: "Desktop", browser: "Test", ip: "127.0.0.1", location: "本地" }),
}));
vi.mock("@/lib/security/audit", () => ({ recordAudit: M.recordAudit }));
vi.mock("@/lib/notifications/store", () => ({ notify: M.notify }));
vi.mock("@/lib/observability/log", () => ({ log: M.log }));

import { GET } from "@/app/api/auth/oauth/bridge/route";

function bridgeRequest(cb: string): Request {
  return new Request(`http://localhost/api/auth/oauth/bridge?cb=${encodeURIComponent(cb)}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  M.getToken.mockResolvedValue({
    oauthProvider: "google",
    oauthProviderId: "g-1",
    email: "oauth@example.com",
    name: "OAuth User",
  });
  M.getRequestUser.mockResolvedValue(null);
  M.upsertOauthUser.mockResolvedValue({
    created: false,
    user: {
      id: "usr_oauth",
      email: "oauth@example.com",
      name: "OAuth User",
      role: "editor",
      status: "active",
    },
  });
  M.addSession.mockReturnValue([{ id: "ses_new" }]);
});

describe("GET /api/auth/oauth/bridge callback validation", () => {
  it.each(["/\\evil.com", "/\\evil.com/path", "//evil.com", "https://evil.com"])(
    "rejects off-origin callback %s and falls back to /dashboard",
    async (cb) => {
      const res = await GET(bridgeRequest(cb));

      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("http://localhost/dashboard");
    }
  );

  it("keeps a valid same-origin relative callback", async () => {
    const res = await GET(bridgeRequest("/settings?tab=security#devices"));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/settings?tab=security#devices");
  });
});
