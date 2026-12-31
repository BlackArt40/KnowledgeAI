// UserSecurity DB-first 路由契约：DB 写失败返回 503 service_unavailable，OCC 冲突返回 409 conflict，
// 错误验证码保持原 400/401（不伪装成 503），失败登录历史写库失败不改变原 401，version 不外泄。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as security2faPOST } from "@/app/api/security/2fa/route";
import { DELETE as sessionsDELETE } from "@/app/api/security/sessions/route";
import { DELETE as sessionByIdDELETE } from "@/app/api/security/sessions/[id]/route";
import { PATCH as privacyPATCH } from "@/app/api/security/privacy/route";
import { GET as securityGET } from "@/app/api/security/route";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as enroll2faPOST } from "@/app/api/auth/2fa-enroll/route";
import { createPreAuthToken, createToken } from "@/lib/auth/session";
import { DEMO_PASSWORD, findUserByEmail } from "@/lib/auth/store";
import { UserVersionConflictError } from "@/lib/db/persist";
import { addSession, getSecurity, start2FAEnrollment, verify2FAEnrollment } from "./store";
import { generateTOTP } from "./totp";

const mocks = vi.hoisted(() => ({
  persistSecurityState: vi.fn(),
  deleteSecurityStateFromDb: vi.fn(),
}));

vi.mock("@/lib/db/persist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/persist")>()),
  persistSecurityState: mocks.persistSecurityState,
  deleteSecurityStateFromDb: mocks.deleteSecurityStateFromDb,
}));

vi.mock("@/lib/security/qr", () => ({
  renderOtpAuthQR: vi.fn(async (uri: string) => ({ dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", uri })),
}));

async function cookieFor(user: { id: string; email: string; name: string; role: "owner" | "admin" | "editor" | "viewer" }): Promise<string> {
  const token = await createToken({ id: user.id, email: user.email, name: user.name, role: user.role }, 300);
  return `kai-token=${token}`;
}

function jsonReq(url: string, method: string, body: unknown, cookie?: string): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function nextStepMs(): number {
  return (Math.floor(Date.now() / 30_000) + 1) * 30_000 + 1_000;
}

async function enrollUser(userId: string, email: string): Promise<{ secret: string }> {
  const e = await start2FAEnrollment(userId, email);
  expect(await verify2FAEnrollment(userId, generateTOTP(e.secret, Date.now()))).toBe(true);
  return { secret: e.secret };
}

beforeEach(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.__KAI_SECURITY_STORE__ = undefined;
  g.__KAI_2FA_LOCKOUT__ = undefined;
  g.__KAI_USER_STORE__ = undefined;
  g.__KAI_ADMIN_STORE__ = undefined;
  delete g.__KAI_REVOKED_JTI__;
  mocks.persistSecurityState.mockReset().mockResolvedValue(undefined);
  mocks.deleteSecurityStateFromDb.mockReset().mockResolvedValue(true);
});

describe("POST /api/security/2fa DB-first 错误映射", () => {
  it("enroll 写库失败 503，OCC 冲突 409，恢复后成功且不泄露 version", async () => {
    const u = findUserByEmail("editor@knowledgeai.dev")!;
    const cookie = await cookieFor(u);

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    const r503 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "enroll" }, cookie));
    expect(r503.status).toBe(503);
    expect((await r503.json()).code).toBe("service_unavailable");
    expect(getSecurity(u.id).twoFactor.pendingSecret).toBeNull();

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError(u.id));
    const r409 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "enroll" }, cookie));
    expect(r409.status).toBe(409);
    expect((await r409.json()).code).toBe("conflict");

    const r200 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "enroll" }, cookie));
    expect(r200.status).toBe(200);
    expect(JSON.stringify(await r200.json())).not.toContain('"version"');

    const list = await securityGET(new Request("http://localhost/api/security", { headers: { cookie } }));
    expect(list.status).toBe(200);
    const listJson = (await list.json()) as Record<string, unknown>;
    expect("version" in listJson).toBe(false);
  });

  it("verify 错误码仍是 400（非 503），写库失败 503；disable 写库失败 503 / 409", async () => {
    const u = findUserByEmail("admin@knowledgeai.dev")!;
    const cookie = await cookieFor(u);
    const wrongCode = "000000";

    await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "enroll" }, cookie));
    const badVerify = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "verify", code: wrongCode }, cookie));
    expect(badVerify.status).toBe(400);

    // 换一个新的 pending secret 确保拿到当前步有效码
    const { secret } = await start2FAEnrollment(u.id, u.email);
    const code = generateTOTP(secret, Date.now());
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    const v503 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "verify", code }, cookie));
    expect(v503.status).toBe(503);

    const v200 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "verify", code }, cookie));
    expect(v200.status).toBe(200);
    expect(getSecurity(u.id).twoFactor.enabled).toBe(true);

    // 错误码 disable → 400，不是 503
    const badDisable = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "disable", code: wrongCode }, cookie));
    expect(badDisable.status).toBe(400);

    // disable 的 verify2FALogin 写库失败 → 503
    const loginStepCode = generateTOTP(secret, nextStepMs());
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    const d503 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "disable", code: loginStepCode }, cookie));
    expect(d503.status).toBe(503);
    expect(is2FAStillEnabled(u.id)).toBe(true);

    // 上一次 verify2FALogin 写库失败未消费 step，重试同一码 disable 成功
    const d200 = await security2faPOST(jsonReq("/api/security/2fa", "POST", { action: "disable", code: loginStepCode }, cookie));
    expect(d200.status).toBe(200);
    expect(is2FAStillEnabled(u.id)).toBe(false);
  });

  it("disable 阶段 OCC 冲突返回 409", async () => {
    const u = findUserByEmail("owner@knowledgeai.dev")!;
    const cookie = await cookieFor(u);
    const { secret } = await enrollUser(u.id, u.email);

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError(u.id));
    const r409 = await security2faPOST(
      jsonReq("/api/security/2fa", "POST", { action: "disable", code: generateTOTP(secret, nextStepMs()) }, cookie)
    );
    expect(r409.status).toBe(409);
    expect((await r409.json()).code).toBe("conflict");
    expect(is2FAStillEnabled(u.id)).toBe(true);
  });
});

function is2FAStillEnabled(userId: string): boolean {
  return getSecurity(userId).twoFactor.enabled;
}

describe("会话与隐私路由 DB-first 错误映射", () => {
  it("DELETE /api/security/sessions 与 /sessions/[id] DB 失败 503、冲突 409，成功 200", async () => {
    const u = findUserByEmail("editor@knowledgeai.dev")!;
    const cookie = await cookieFor(u);
    await addSession(u.id, { device: "A", browser: "B", ip: "127.0.0.1", location: "L" });
    const cur = getSecurity(u.id).sessions[0]!;

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    expect((await sessionByIdDELETE(new Request(`http://localhost/api/security/sessions/${cur.id}`, { method: "DELETE", headers: { cookie } }), { params: Promise.resolve({ id: cur.id }) })).status).toBe(503);
    expect(getSecurity(u.id).sessions).toHaveLength(1);

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError(u.id));
    expect((await sessionByIdDELETE(new Request(`http://localhost/api/security/sessions/${cur.id}`, { method: "DELETE", headers: { cookie } }), { params: Promise.resolve({ id: cur.id }) })).status).toBe(409);

    const okOne = await sessionByIdDELETE(new Request(`http://localhost/api/security/sessions/${cur.id}`, { method: "DELETE", headers: { cookie } }), { params: Promise.resolve({ id: cur.id }) });
    expect(okOne.status).toBe(200);

    await addSession(u.id, { device: "A", browser: "B", ip: "127.0.0.1", location: "L" });
    await addSession(u.id, { device: "C", browser: "D", ip: "127.0.0.1", location: "L" }); // 产生非当前会话
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    expect((await sessionsDELETE(new Request("http://localhost/api/security/sessions", { method: "DELETE", headers: { cookie } }))).status).toBe(503);
    expect((await sessionsDELETE(new Request("http://localhost/api/security/sessions", { method: "DELETE", headers: { cookie } }))).status).toBe(200);
  });

  it("PATCH /api/security/privacy DB 失败 503、冲突 409、成功 200", async () => {
    const u = findUserByEmail("editor@knowledgeai.dev")!;
    const cookie = await cookieFor(u);
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    expect((await privacyPATCH(jsonReq("/api/security/privacy", "PATCH", { analytics: false }, cookie))).status).toBe(503);
    expect(getSecurity(u.id).privacy.analytics).toBe(true);

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError(u.id));
    expect((await privacyPATCH(jsonReq("/api/security/privacy", "PATCH", { analytics: false }, cookie))).status).toBe(409);

    const ok = await privacyPATCH(jsonReq("/api/security/privacy", "PATCH", { analytics: false }, cookie));
    expect(ok.status).toBe(200);
    expect(getSecurity(u.id).privacy.analytics).toBe(false);
  });
});

describe("login / 2fa-enroll 路由 DB-first 边界", () => {
  it("login 错误 TOTP 时失败历史写库失败仍返回 401；正确 TOTP 写库失败 503 且重试同码可成功", async () => {
    const u = findUserByEmail("editor@knowledgeai.dev")!;
    const { secret } = await enrollUser(u.id, u.email);
    const wrong = generateTOTP(secret, (Math.floor(Date.now() / 30_000) - 10) * 30_000);

    // verify2FALogin 对错误码不写库；唯一一次 persistSecurityState 来自失败历史 recordLogin
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    const r401 = await loginPOST(jsonReq("/api/auth/login", "POST", { email: u.email, password: DEMO_PASSWORD, totpCode: wrong }));
    expect(r401.status).toBe(401);
    expect((await r401.json()).code).toBe("twofa_invalid");

    const goodCode = generateTOTP(secret, nextStepMs());
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    const r503 = await loginPOST(jsonReq("/api/auth/login", "POST", { email: u.email, password: DEMO_PASSWORD, totpCode: goodCode }));
    expect(r503.status).toBe(503);
    expect((await r503.json()).code).toBe("service_unavailable");

    // 写库失败未消费 TOTP step，同一码重试登录成功
    const r200 = await loginPOST(jsonReq("/api/auth/login", "POST", { email: u.email, password: DEMO_PASSWORD, totpCode: goodCode }));
    expect(r200.status).toBe(200);
  });

  it("login 普通成功路径 addSession 写库失败 503、冲突 409、恢复后 200", async () => {
    const u = findUserByEmail("viewer@knowledgeai.dev")!;
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    expect((await loginPOST(jsonReq("/api/auth/login", "POST", { email: u.email, password: DEMO_PASSWORD }))).status).toBe(503);

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError(u.id));
    expect((await loginPOST(jsonReq("/api/auth/login", "POST", { email: u.email, password: DEMO_PASSWORD }))).status).toBe(409);

    expect((await loginPOST(jsonReq("/api/auth/login", "POST", { email: u.email, password: DEMO_PASSWORD }))).status).toBe(200);
  });

  it("POST /api/auth/2fa-enroll 写库失败 503、冲突 409，错误码仍 400", async () => {
    const u = findUserByEmail("editor@knowledgeai.dev")!;
    const preAuthToken = await createPreAuthToken({ id: u.id, email: u.email, name: u.name, role: u.role });

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    const r503 = await enroll2faPOST(jsonReq("/api/auth/2fa-enroll", "POST", { preAuthToken, action: "enroll" }));
    expect(r503.status).toBe(503);

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError(u.id));
    expect((await enroll2faPOST(jsonReq("/api/auth/2fa-enroll", "POST", { preAuthToken, action: "enroll" }))).status).toBe(409);

    const rEnroll = await enroll2faPOST(jsonReq("/api/auth/2fa-enroll", "POST", { preAuthToken, action: "enroll" }));
    expect(rEnroll.status).toBe(200);

    const rBad = await enroll2faPOST(jsonReq("/api/auth/2fa-enroll", "POST", { preAuthToken, action: "verify", code: "000000" }));
    expect(rBad.status).toBe(400);
  });
});
