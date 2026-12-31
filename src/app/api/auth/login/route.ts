import { NextResponse } from "next/server";
import { verifyCredentials, sanitize, isAccountLocked } from "@/lib/auth/store";
import { createToken, createPreAuthToken } from "@/lib/auth/session";
import { notify } from "@/lib/notifications/store";
import { addSession, recordLogin, is2FAEnabled, is2FAVerificationLocked, verify2FALogin, mustEnroll2FA } from "@/lib/security/store";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { recordAudit } from "@/lib/security/audit";
import { effectiveWorkspacePlan } from "@/lib/workspace/store";
import { ensureHydrated } from "@/lib/db/hydrate";
import { LoginRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { apiError, apiServiceUnavailable } from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";

// POST /api/auth/login { email, password, totpCode? }
// Three possible outcomes once the password is verified:
//   1. 2FA enabled            -> { requires2FA: true } (client re-calls with totpCode)
//   2. 2FA required by admin  -> { mustEnroll2FA: true, preAuthToken } (forced enrollment)
//                               but not yet enabled
//   3. Otherwise              -> { user, token } (session issued)
export const POST = withRoute("POST /api/auth/login", handlePOST);
async function handlePOST(req: Request) {
  // 2FA state must be loaded before making any auth decision. Proxy normally
  // gates non-ready traffic with 503 already; keep an explicit guard so direct
  // invocation / failure backoff never serves against half-hydrated stores.
  try {
    await ensureHydrated();
  } catch (err) {
    log.error({ err }, "[auth/login] hydration not ready");
    return apiServiceUnavailable("数据初始化中，请稍后重试");
  }
  const parsed = await parseBody(req, LoginRequest);
  if (!parsed.ok) return parsed.response;
  const { email, password, totpCode } = parsed.data;

  // Client info is needed for failed-login auditing and for the successful
  // login record, so resolve it once up front.
  const info = clientInfoFromRequest(req);

  const user = await verifyCredentials(email, password);
  if (!user) {
    // Failed password attempts are sensitive - audit them (no user id
    // exists yet, so the attempted email is recorded as the actor).
    recordAudit({
      actorId: null,
      actor: email,
      action: "auth.login_failed",
      target: "登录",
      detail: "密码错误",
      ip: info.ip,
    });
    // Surface the lockout so the client can tell the user to wait
    // instead of retrying (which would just extend the lock window).
    if (isAccountLocked(email)) {
      return apiError(429, "account_locked", "账户已被暂时锁定，请 15 分钟后重试", { locked: true });
    }
    return apiError(401, "invalid_credentials", "邮箱或密码不正确");
  }

  // Ban must block new sessions too, otherwise the admin action is cosmetic
  // (the guard also rejects banned accounts on every later request).
  if (user.status !== "active") {
    recordAudit({
      actorId: user.id,
      actor: user.name,
      action: "auth.login_blocked",
      target: "登录",
      detail: `账号状态为 ${user.status}，拒绝登录`,
      ip: info.ip,
    });
    return apiError(403, "account_banned", "账号已被封禁，请联系管理员");
  }

  // ── 2FA check ──────────────────────────────────────────────────────────
  if (is2FAEnabled(user.id)) {
    if (!totpCode) {
      // First step: password OK, but 2FA required
      return NextResponse.json({
        requires2FA: true,
        message: "请输入两步验证码",
      });
    }
    // A stolen password must not allow unlimited TOTP guessing. The
    // lockout is enforced inside verify2FALogin (5 fails / 15 min); check it
    // up front so a locked user gets an explicit 429 instead of a generic 401.
    if (is2FAVerificationLocked(user.id)) {
      return apiError(429, "account_locked", "两步验证失败次数过多，请 15 分钟后重试", { locked: true });
    }
    // Verify TOTP or backup code. A wrong code is a failed login attempt -
    // record it so brute-force tries surface in the user's login history.
    let ok: boolean;
    try {
      ok = await verify2FALogin(user.id, totpCode.trim());
    } catch (err) {
      if (err instanceof UserVersionConflictError) {
        return apiError(409, "conflict", "两步验证状态已被并发修改，请重试");
      }
      log.error({ err, userId: user.id }, "[auth/login] verify2FALogin DB write failed");
      return apiServiceUnavailable("两步验证服务暂时不可用，请稍后重试");
    }
    if (!ok) {
      // Failed-attempt audit history is non-critical telemetry: a DB failure
      // here must never mask the wrong-code 401/429 or interfere with lockout.
      await recordLogin(user.id, { device: info.device, ip: info.ip, location: info.location, success: false }).catch((err) => {
        log.error({ err, userId: user.id }, "[auth/login] failed-2FA recordLogin DB write failed");
      });
      recordAudit({
        actorId: user.id,
        actor: user.name,
        action: "auth.login_failed_2fa",
        target: "两步验证",
        detail: "TOTP/恢复码验证失败",
        ip: info.ip,
      });
      if (is2FAVerificationLocked(user.id)) {
        return apiError(429, "account_locked", "两步验证失败次数过多，请 15 分钟后重试", { locked: true });
      }
      return apiError(401, "twofa_invalid", "两步验证码不正确");
    }
  } else if (mustEnroll2FA(user.id, user.role)) {
    // Admin requires 2FA for this role but the user hasn't enrolled yet.
    // Issue a short-lived pre-auth token so they can enroll, but do NOT
    // create a session until enrollment completes.
    const preAuthToken = await createPreAuthToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });
    return NextResponse.json({
      mustEnroll2FA: true,
      preAuthToken,
      message: "管理员已为该角色开启两步验证强制策略，请先完成两步验证绑定。",
    });
  }

  // Record this real login: an active session + a login-history entry.
  // Sessions[0].id doubles as the JWT's jti - revoking the session
  // from settings invalidates the 7-day token immediately.
  let sessions: Awaited<ReturnType<typeof addSession>>;
  try {
    sessions = await addSession(user.id, info);
    await recordLogin(user.id, { device: info.device, ip: info.ip, location: info.location, success: true });
  } catch (err) {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "登录会话已被并发修改，请重试");
    }
    log.error({ err, userId: user.id }, "[auth/login] session DB write failed");
    return apiServiceUnavailable("登录会话服务暂时不可用，请稍后重试");
  }
  recordAudit({
    actorId: user.id,
    actor: user.name,
    action: "auth.login_success",
    target: "登录",
    detail: `${info.device} · ${info.ip}`,
    ip: info.ip,
  });

  // Security alert: notify on login (especially useful for detecting unauthorized access)
  notify(
    user.id,
    "securityAlert",
    "检测到新登录",
    `${user.name} 在 ${info.device}（${info.browser}）上登录了账号，IP: ${info.ip}。`,
    "/settings"
  );

  const token = await createToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  }, 7 * 86400, { jti: sessions[0]?.id });

  // `plan` 与 /api/auth/me 同口径：返回当前工作区的生效套餐（用户级 plan 列已删除）
  const res = NextResponse.json({
    user: { ...sanitize(user), plan: effectiveWorkspacePlan(req, user) },
    token,
  });
  res.cookies.set("kai-token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 7 * 86400,
    path: "/",
  });
  return res;
}
