// Security scan regression: PATCH /api/auth/me password change neither revoked
// existing sessions nor tied the re-issued JWT jti to a session record.

import { beforeEach, describe, expect, it } from "vitest";
import { GET, PATCH } from "@/app/api/auth/me/route";
import { createToken, verifyTokenClaims } from "@/lib/auth/session";
import { createUser, getUserById } from "@/lib/auth/store";
import { addSession, getSecurity } from "@/lib/security/store";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_USER_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_SECURITY_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_REVOKED_JTI__;
});

async function createAccount() {
  const created = await createUser("改密用户", "pwchange@test.local", "oldpassword", "editor");
  if ("error" in created) throw new Error(created.error);
  return created;
}

describe("PATCH /api/auth/me 改密会话管理", () => {
  it("改密后旧 token 立即失效，新 token 绑定到新会话记录", async () => {
    const user = await createAccount();
    const sessions = await addSession(user.id, { device: "Desktop", browser: "Test", ip: "127.0.0.1", location: "本地" });
    const oldToken = await createToken(
      { id: user.id, email: user.email, name: user.name, role: user.role },
      3600,
      { jti: sessions[0].id }
    );
    const oldCookie = `kai-token=${oldToken}`;

    const before = await GET(new Request("http://localhost/api/auth/me", { headers: { cookie: oldCookie } }));
    expect(before.status).toBe(200);

    const res = await PATCH(
      new Request("http://localhost/api/auth/me", {
        method: "PATCH",
        headers: { cookie: oldCookie, "content-type": "application/json" },
        body: JSON.stringify({ currentPassword: "oldpassword", newPassword: "newpassword123" }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string };
    expect(body.token).toBeTruthy();
    expect(res.headers.get("set-cookie") ?? "").toContain("kai-token=");

    // 旧会话/token 已吊销：旧 cookie 立即 401
    const afterOld = await GET(new Request("http://localhost/api/auth/me", { headers: { cookie: oldCookie } }));
    expect(afterOld.status).toBe(401);
    expect(getUserById(user.id)?.passwordHash).not.toBeNull();

    // 新 token 可用，且 jti 对应内存里唯一的新会话记录
    const afterNew = await GET(
      new Request("http://localhost/api/auth/me", { headers: { cookie: `kai-token=${body.token}` } })
    );
    expect(afterNew.status).toBe(200);

    const claims = await verifyTokenClaims(body.token);
    expect(claims?.jti).toBeTruthy();
    const active = getSecurity(user.id).sessions;
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(claims?.jti);
  });
});
