// P0-5 路由验收：DB 写失败时返回规范 JSON 5xx（不返回 200 假成功、不把 DB 故障当 400 用户错误），
// 内存保持不变；冲突返回 409（令牌重放保持 400）；恢复后可重试成功。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as registerPOST } from "@/app/api/auth/register/route";
import { POST as resetPasswordPOST } from "@/app/api/auth/reset-password/route";
import { POST as forgotPasswordPOST } from "@/app/api/auth/forgot-password/route";
import { POST as verifyEmailPOST } from "@/app/api/auth/verify-email/route";
import { POST as resendVerifyPOST } from "@/app/api/auth/verify-email/resend/route";
import { PATCH as mePATCH } from "@/app/api/auth/me/route";
import { PATCH as adminUserPATCH } from "@/app/api/admin/users/[id]/route";
import { DELETE as oauthLinkDELETE } from "@/app/api/auth/oauth/link/route";
import { findUserByEmail, getUserById } from "@/lib/auth/store";
import { issuePasswordReset, consumePasswordReset } from "@/lib/auth/password-reset";
import { issueEmailVerification } from "@/lib/auth/email-verify";
import { linkOauthToUser } from "@/lib/auth/oauth-link";
import { createToken } from "@/lib/auth/session";
import { UserVersionConflictError } from "@/lib/db/persist";
import { getConfig } from "@/lib/admin/store";

const mocks = vi.hoisted(() => ({ persistUser: vi.fn() }));

vi.mock("@/lib/db/persist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/persist")>()),
  persistUser: mocks.persistUser,
}));

beforeEach(() => {
  const g = globalThis as unknown as { __KAI_USER_STORE__?: unknown };
  g.__KAI_USER_STORE__ = undefined;
  mocks.persistUser.mockReset().mockResolvedValue(undefined);
  getConfig().allowSignup = true;
});

async function cookieFor(id: string, email: string, role: "owner" | "admin" | "editor"): Promise<string> {
  const token = await createToken({ id, email, name: id, role }, 60);
  return `kai-token=${token}`;
}

describe("身份路由在 DB 故障下的响应契约", () => {
  it("POST /api/auth/register DB 失败返回 503 且不建内存用户，重试 201 且不泄露内部字段", async () => {
    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const body = { name: "新用户", email: "route-reg@example.test", password: "password123" };
    const r1 = await registerPOST(new Request("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    expect(r1.status).toBe(503);
    expect((await r1.json()).code).toBe("service_unavailable");
    expect(findUserByEmail(body.email)).toBeNull();

    const r2 = await registerPOST(new Request("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    expect(r2.status).toBe(201);
    const json = await r2.json();
    expect(json.user.email).toBe(body.email);
    expect(json.user).not.toHaveProperty("passwordHash");
    expect(json.user).not.toHaveProperty("version");
  });

  it("PATCH /api/auth/me DB 失败返回 503 不改名，OCC 冲突返回 409", async () => {
    const cookie = await cookieFor("usr_editor", "editor@knowledgeai.dev", "editor");
    const oldName = getUserById("usr_editor")!.name;
    const mkReq = () => new Request("http://localhost/api/auth/me", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "接口新名字" }),
    });

    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const r503 = await mePATCH(mkReq());
    expect(r503.status).toBe(503);
    expect(getUserById("usr_editor")!.name).toBe(oldName);

    mocks.persistUser.mockRejectedValueOnce(new UserVersionConflictError("usr_editor"));
    const r409 = await mePATCH(mkReq());
    expect(r409.status).toBe(409);
    expect((await r409.json()).code).toBe("conflict");
    expect(getUserById("usr_editor")!.name).toBe(oldName);

    const r200 = await mePATCH(mkReq());
    expect(r200.status).toBe(200);
    expect(getUserById("usr_editor")!.name).toBe("接口新名字");
  });

  it("POST /api/auth/reset-password DB 失败返回 503 且原令牌仍可用于重试", async () => {
    const token = (await issuePasswordReset("editor@knowledgeai.dev"))!;
    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const mkReq = () => new Request("http://localhost/api/auth/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, password: "newpass12345" }),
    });
    expect((await resetPasswordPOST(mkReq())).status).toBe(503);
    expect("error" in consumePasswordReset(token)).toBe(false);
    expect((await resetPasswordPOST(mkReq())).status).toBe(200);
  });

  it("POST /api/auth/verify-email DB 失败返回 503，用户可重试", async () => {
    const token = (await issueEmailVerification("editor@knowledgeai.dev"))!;
    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const mkReq = () => new Request("http://localhost/api/auth/verify-email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect((await verifyEmailPOST(mkReq())).status).toBe(503);
    expect((await verifyEmailPOST(mkReq())).status).toBe(200);
  });

  it("forgot-password / resend 在 DB 故障下保持反枚举统一响应，不发放未落盘链接", async () => {
    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const forgotRes = await forgotPasswordPOST(new Request("http://localhost/api/auth/forgot-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "editor@knowledgeai.dev" }),
    }));
    expect(forgotRes.status).toBe(200);
    expect(await forgotRes.json()).toEqual({ ok: true });

    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const resendRes = await resendVerifyPOST(new Request("http://localhost/api/auth/verify-email/resend", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "editor@knowledgeai.dev" }),
    }));
    expect(resendRes.status).toBe(200);
    expect(await resendRes.json()).toEqual({ ok: true });
  });

  it("PATCH /api/admin/users/[id] DB 失败返回 503 不封号，冲突 409，重试 200", async () => {
    const adminCookie = await cookieFor("usr_admin", "admin@knowledgeai.dev", "admin");
    const mkReq = () => new Request("http://localhost/api/admin/users/usr_editor", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ status: "banned" }),
    }) as never;
    const params = { params: Promise.resolve({ id: "usr_editor" }) };

    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    expect((await adminUserPATCH(mkReq(), params)).status).toBe(503);
    expect(getUserById("usr_editor")!.status).toBe("active");

    mocks.persistUser.mockRejectedValueOnce(new UserVersionConflictError("usr_editor"));
    expect((await adminUserPATCH(mkReq(), params)).status).toBe(409);
    expect(getUserById("usr_editor")!.status).toBe("active");

    expect((await adminUserPATCH(mkReq(), params)).status).toBe(200);
    expect(getUserById("usr_editor")!.status).toBe("banned");
  });

  it("DELETE /api/auth/oauth/link DB 失败返回 503 且绑定不丢", async () => {
    const editor = getUserById("usr_editor")!;
    const linked = await linkOauthToUser(editor, {
      provider: "google",
      providerUserId: "g-777",
      email: editor.email,
      name: editor.name,
    });
    expect("user" in linked).toBe(true);

    const cookie = await cookieFor("usr_editor", "editor@knowledgeai.dev", "editor");
    mocks.persistUser.mockRejectedValueOnce(new Error("pg down"));
    const r503 = await oauthLinkDELETE(new Request("http://localhost/api/auth/oauth/link?provider=google", {
      method: "DELETE",
      headers: { cookie },
    }));
    expect(r503.status).toBe(503);
    expect(getUserById("usr_editor")!.oauthLinks?.google).toBe("g-777");
  });
});
