import { NextResponse } from "next/server";
import { verifyPreAuthToken, createToken } from "@/lib/auth/session";
import { start2FAEnrollment, verify2FAEnrollment, addSession, recordLogin, is2FAEnabled, is2FAVerificationLocked } from "@/lib/security/store";
import { renderOtpAuthQR } from "@/lib/security/qr";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { notify } from "@/lib/notifications/store";
import { ensureHydrated } from "@/lib/db/hydrate";
import { TwoFactorEnrollRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiError, apiServiceUnavailable, apiUnauthorized } from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";

export const dynamic = "force-dynamic";

// POST /api/auth/2fa-enroll
// Forced 2FA enrollment for users whose role requires 2FA. Authenticates via a
// short-lived pre-auth token (issued by /api/auth/login) rather than a session.
//
// Body:
//   { preAuthToken, action: "enroll" }                 -> start enrollment
//   { preAuthToken, action: "verify", code: "123456" } -> activate 2FA + issue session
export const POST = withRoute("POST /api/auth/2fa-enroll", handlePOST);
async function handlePOST(req: Request) {
  try {
    await ensureHydrated();
  } catch (err) {
    log.error({ err }, "[auth/2fa-enroll] hydration not ready");
    return apiServiceUnavailable("数据初始化中，请稍后重试");
  }
  const parsed = await parseBody(req, TwoFactorEnrollRequest);
  if (!parsed.ok) return parsed.response;
  const { preAuthToken, code } = parsed.data;

  const preAuth = preAuthToken ? await verifyPreAuthToken(preAuthToken) : null;
  if (!preAuth) {
    return apiUnauthorized("预授权令牌无效或已过期，请重新登录");
  }

  // A preAuthToken is for first-time forced enrollment only. Once 2FA is
  // already enabled, reject it so the token can't be replayed within its 5-min
  // validity window to overwrite the TOTP secret/backup codes or mint extra
  // sessions. Changes to an already-enabled account must go through an
  // authenticated session, not a pre-auth token.
  if (is2FAEnabled(preAuth.id)) {
    return apiError(
      409,
      "conflict",
      "两步验证已开启，无需重复绑定；如需修改请登录后在设置中操作。"
    );
  }

  const action = parsed.data.action || "enroll";
  const lockedResponse = () =>
    apiError(429, "rate_limited", "验证码失败次数过多，请 15 分钟后重试", { locked: true });

  const dbWriteErrorResponse = (err: unknown) => {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "两步验证状态已被并发修改，请重试");
    }
    log.error({ err, userId: preAuth.id, action }, "[auth/2fa-enroll] DB write failed");
    return apiServiceUnavailable("两步验证服务暂时不可用，请稍后重试");
  };

  switch (action) {
    case "enroll": {
      let result: Awaited<ReturnType<typeof start2FAEnrollment>>;
      try {
        result = await start2FAEnrollment(preAuth.id, preAuth.email);
      } catch (err) {
        return dbWriteErrorResponse(err);
      }
      const qr = await renderOtpAuthQR(result.qrCodeUri);
      return NextResponse.json({
        action: "enroll",
        secret: result.secret,
        qrCodeUri: result.qrCodeUri,
        qrCodeDataUrl: qr.dataUrl,
        backupCodes: result.backupCodes,
        message: "请使用验证器 App 扫描二维码，然后输入 6 位验证码完成绑定。",
      });
    }

    case "verify": {
      if (!code || !/^\d{6}$/.test(code.trim())) {
        return apiBadRequest("请输入 6 位验证码");
      }
      if (is2FAVerificationLocked(preAuth.id)) {
        return lockedResponse();
      }
      let ok: boolean;
      try {
        ok = await verify2FAEnrollment(preAuth.id, code.trim());
      } catch (err) {
        return dbWriteErrorResponse(err);
      }
      if (!ok) {
        if (is2FAVerificationLocked(preAuth.id)) {
          return lockedResponse();
        }
        return apiError(400, "twofa_invalid", "验证码不正确，请重试");
      }
      // Enrollment complete: create the real session now.
      // Session id = JWT jti (revoking the session kills the token).
      const info = clientInfoFromRequest(req);
      let sessions: Awaited<ReturnType<typeof addSession>>;
      try {
        sessions = await addSession(preAuth.id, info);
        await recordLogin(preAuth.id, { device: info.device, ip: info.ip, location: info.location, success: true });
      } catch (err) {
        return dbWriteErrorResponse(err);
      }
      notify(
        preAuth.id,
        "securityAlert",
        "两步验证已开启",
        `${preAuth.name} 已开启两步验证并完成登录，IP: ${info.ip}。`,
        "/settings"
      );
      const token = await createToken({
        id: preAuth.id,
        email: preAuth.email,
        name: preAuth.name,
        role: preAuth.role as "owner" | "admin" | "editor" | "viewer",
      }, 7 * 86400, { jti: sessions[0]?.id });
      const user = {
        id: preAuth.id,
        email: preAuth.email,
        name: preAuth.name,
        role: preAuth.role,
      };
      const res = NextResponse.json({ action: "verify", enabled: true, user, token });
      res.cookies.set("kai-token", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 86400,
        path: "/",
      });
      return res;
    }

    default:
      return apiBadRequest("未知操作");
  }
}
