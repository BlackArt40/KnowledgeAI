// OAuth single-track session convergence: the bridge must hand over to
// kai-token (or finish bind/fail) and expire every Auth.js session cookie on
// ALL terminal redirects so the browser never keeps a second user session.

import { beforeEach, describe, expect, it, vi } from "vitest";

const M = vi.hoisted(() => ({
  getToken: vi.fn(),
  createToken: vi.fn(async () => "minted-kai-token"),
  getRequestUser: vi.fn(),
  getUserById: vi.fn(),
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
vi.mock("@/lib/auth/session", () => ({ createToken: M.createToken }));
vi.mock("@/lib/auth/store", () => ({ getUserById: M.getUserById }));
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

const OWNER = { id: "usr_owner", email: "owner@example.com", name: "Owner", role: "editor", status: "active" };

function bridgeRequest(search = ""): Request {
  return new Request(`http://localhost/api/auth/oauth/bridge${search}`);
}

function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

function expectAuthJsCookiesCleared(res: Response) {
  const cookies = setCookies(res);
  const plain = cookies.find((c) => c.startsWith("authjs.session-token="));
  const secure = cookies.find((c) => c.startsWith("__Secure-authjs.session-token="));
  expect(plain).toBeDefined();
  expect(secure).toBeDefined();
  for (const cookie of [plain!, secure!]) {
    expect(cookie).toContain("Max-Age=0");
    expect(cookie.toLowerCase()).toContain("expires=thu, 01 jan 1970");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
  }
  expect(plain!.startsWith("authjs.session-token=;")).toBe(true);
  expect(/;\s*Secure\b/i.test(plain!)).toBe(false);
  expect(secure!.startsWith("__Secure-authjs.session-token=;")).toBe(true);
  expect(/;\s*Secure\b/i.test(secure!)).toBe(true);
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
  M.getUserById.mockReturnValue(OWNER);
  M.upsertOauthUser.mockResolvedValue({ created: false, user: { ...OWNER, id: "usr_oauth", email: "oauth@example.com" } });
  M.linkOauthToUser.mockResolvedValue({ user: OWNER });
  M.addSession.mockReturnValue([{ id: "ses_new" }]);
});

describe("OAuth bridge single-session handoff", () => {
  it("login success sets kai-token and expires both Auth.js session cookies", async () => {
    const res = await GET(bridgeRequest());

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/dashboard");
    const cookies = setCookies(res);
    expect(cookies.some((c) => c.startsWith("kai-token=minted-kai-token;"))).toBe(true);
    expectAuthJsCookiesCleared(res);
  });

  it("login failure (upsert error) redirects oauth_failed and clears Auth.js cookies without kai-token", async () => {
    M.upsertOauthUser.mockResolvedValue({ error: "account disabled" });

    const res = await GET(bridgeRequest());

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/login?error=oauth_failed");
    expectAuthJsCookiesCleared(res);
    expect(setCookies(res).some((c) => c.startsWith("kai-token="))).toBe(false);
    expect(M.createToken).not.toHaveBeenCalled();
  });

  it("missing Auth.js profile redirects oauth_failed and clears Auth.js cookies", async () => {
    M.getToken.mockResolvedValue(null);

    const res = await GET(bridgeRequest());

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/login?error=oauth_failed");
    expectAuthJsCookiesCleared(res);
    expect(setCookies(res).some((c) => c.startsWith("kai-token="))).toBe(false);
  });

  it("incomplete Auth.js profile (no email) redirects oauth_failed and clears Auth.js cookies", async () => {
    M.getToken.mockResolvedValue({ oauthProvider: "google", oauthProviderId: "g-1", email: "" });

    const res = await GET(bridgeRequest());

    expect(res.headers.get("location")).toBe("http://localhost/login?error=oauth_failed");
    expectAuthJsCookiesCleared(res);
    expect(setCookies(res).some((c) => c.startsWith("kai-token="))).toBe(false);
  });

  it("bind success redirects to settings, clears Auth.js cookies, and keeps existing kai-token", async () => {
    M.getRequestUser.mockResolvedValue(OWNER);

    const res = await GET(bridgeRequest());

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/settings?tab=security");
    expectAuthJsCookiesCleared(res);
    expect(setCookies(res).some((c) => c.startsWith("kai-token="))).toBe(false);
    expect(M.createToken).not.toHaveBeenCalled();
    expect(M.upsertOauthUser).not.toHaveBeenCalled();
  });

  it("bind conflict redirects oauth_link_conflict, clears Auth.js cookies, and sets no kai-token", async () => {
    M.getRequestUser.mockResolvedValue(OWNER);
    M.linkOauthToUser.mockResolvedValue({ error: "该社交账号已绑定其他用户" });

    const res = await GET(bridgeRequest());

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/login?error=oauth_link_conflict");
    expectAuthJsCookiesCleared(res);
    expect(setCookies(res).some((c) => c.startsWith("kai-token="))).toBe(false);
    expect(M.createToken).not.toHaveBeenCalled();
  });

  it("bind with missing local target redirects oauth_failed and clears Auth.js cookies", async () => {
    M.getRequestUser.mockResolvedValue(OWNER);
    M.getUserById.mockReturnValue(null);

    const res = await GET(bridgeRequest());

    expect(res.headers.get("location")).toBe("http://localhost/login?error=oauth_failed");
    expectAuthJsCookiesCleared(res);
    expect(setCookies(res).some((c) => c.startsWith("kai-token="))).toBe(false);
  });
});
