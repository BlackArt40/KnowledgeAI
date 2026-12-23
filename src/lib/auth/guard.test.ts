// Unit tests: auth/guard (request auth + authorization on constructed Requests).
import { describe, it, expect } from "vitest";
import { authorize, getRequestUser, resolveAuth } from "./guard";
import { createToken, type AuthUser } from "./session";
import { createKey, deleteKey } from "@/lib/api-keys/store";

const user: AuthUser = { id: "usr_owner", email: "owner@knowledgeai.dev", name: "Owner", role: "owner" };

function reqWith(headers: Record<string, string>): Request {
  return new Request("http://localhost/api/test", { headers });
}

describe("getRequestUser", () => {
  it("resolves identity from the kai-token cookie", async () => {
    const token = await createToken(user);
    const u = await getRequestUser(reqWith({ cookie: `kai-token=${token}` }));
    expect(u?.id).toBe("usr_owner");
    expect(u?.role).toBe("owner");
    expect(typeof u?.workspaceId).toBe("string");
  });

  it("resolves identity from a Bearer token", async () => {
    const token = await createToken(user);
    const u = await getRequestUser(reqWith({ authorization: `Bearer ${token}` }));
    expect(u?.id).toBe("usr_owner");
  });

  it("returns null with no credentials or invalid tokens", async () => {
    expect(await getRequestUser(reqWith({}))).toBeNull();
    expect(await getRequestUser(reqWith({ cookie: "kai-token=garbage" }))).toBeNull();
  });

  it("returns null for unknown API keys", async () => {
    const u = await getRequestUser(reqWith({ authorization: "Bearer kai_sk_doesnotexist123" }));
    expect(u).toBeNull();
  });

  it("rejects valid API keys unless the route explicitly opts in", async () => {
    const key = createKey("guard-api-key", ["chat:read"], user.id);
    const req = reqWith({ authorization: `Bearer ${key.secret}` });
    try {
      expect(await getRequestUser(req)).toBeNull();
      expect((await getRequestUser(req, { allowApiKey: true }))?.id).toBe(user.id);
    } finally {
      await deleteKey(key.id, user.id);
    }
  });
});

describe("authorize", () => {
  it("allows roles at or above minRole", async () => {
    const token = await createToken(user);
    const guard = await authorize(reqWith({ cookie: `kai-token=${token}` }), { minRole: "admin" });
    expect(guard.error).toBeNull();
    expect(guard.user?.id).toBe("usr_owner");
  });

  it("rejects anonymous with 401", async () => {
    const guard = await authorize(reqWith({}), { minRole: "owner" });
    expect(guard.error?.status).toBe(401);
  });

  it("rejects below minRole with 403 (live account wins over token claim)", async () => {
    // The JWT claims owner, but usr_editor is an editor in the account store:
    // authorization must follow the live role, not a stale/forged claim.
    const token = await createToken({
      ...user,
      id: "usr_editor",
      email: "editor@knowledgeai.dev",
      role: "owner",
    });
    const guard = await authorize(reqWith({ cookie: `kai-token=${token}` }), { minRole: "admin" });
    expect(guard.error?.status).toBe(403);
  });

  it("enforces capability permissions", async () => {
    const editor = { ...user, id: "usr_editor", email: "editor@knowledgeai.dev", role: "editor" as const };
    const editorToken = await createToken(editor);
    const viewer = { ...user, id: "usr_viewer", email: "viewer@knowledgeai.dev", role: "viewer" as const };
    const viewerToken = await createToken(viewer);

    const create = await authorize(reqWith({ cookie: `kai-token=${editorToken}` }), {
      permission: "kb.create",
    });
    expect(create.error).toBeNull();
    expect(create.user?.role).toBe("editor");

    const denied = await authorize(reqWith({ cookie: `kai-token=${viewerToken}` }), {
      permission: "kb.create",
    });
    expect(denied.error?.status).toBe(403);
  });

  it("enforces API-key scopes and rejects keys on session-only routes", async () => {
    const key = createKey("guard-scope-key", ["chat:read"], user.id);
    const req = reqWith({ authorization: `Bearer ${key.secret}` });
    try {
      const ok = await authorize(req, { allowApiKey: true, apiKeyScope: "chat:read" });
      expect(ok.error).toBeNull();
      expect(ok.user?.id).toBe(user.id);
      expect(ok.apiKey?.id).toBe(key.id);

      const wrongScope = await authorize(req, { allowApiKey: true, apiKeyScope: "kb:write" });
      expect(wrongScope.error?.status).toBe(403);
      expect(wrongScope.error?.headers.get("X-KAI-Required-Scope")).toBe("kb:write");

      const sessionOnly = await authorize(req, { minRole: "admin" });
      expect(sessionOnly.error?.status).toBe(401);

      const resolved = await resolveAuth(req, { allowApiKey: true });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.auth.kind).toBe("apikey");
    } finally {
      await deleteKey(key.id, user.id);
    }
  });

  it("401s an unknown API key when allowApiKey is enabled", async () => {
    const res = await resolveAuth(reqWith({ authorization: "Bearer kai_sk_deadbeef" }), {
      allowApiKey: true,
      apiKeyScope: "kb:read",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.status).toBe(401);
  });
});

describe("banned accounts", () => {
  it("a live token stops working immediately after a ban", async () => {
    const { setUserStatus } = await import("./store");
    const editor = { ...user, id: "usr_editor", email: "editor@knowledgeai.dev", role: "editor" as const };
    const token = await createToken(editor);
    try {
      await setUserStatus("usr_editor", "banned");
      expect(await getRequestUser(reqWith({ cookie: `kai-token=${token}` }))).toBeNull();
    } finally {
      await setUserStatus("usr_editor", "active");
    }
    expect((await getRequestUser(reqWith({ cookie: `kai-token=${token}` })))?.id).toBe("usr_editor");
  });
});
