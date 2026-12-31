import { NextResponse } from "next/server";
import {
  start2FAEnrollment,
  verify2FAEnrollment,
  disable2FA,
  verify2FALogin,
  is2FAVerificationLocked,
} from "@/lib/security/store";
import { renderOtpAuthQR } from "@/lib/security/qr";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { ensureHydrated } from "@/lib/db/hydrate";
import { TwoFactorManageRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiError, apiServiceUnavailable, apiUnauthorized } from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";

export const dynamic = "force-dynamic";

// POST /api/security/2fa
// Body options:
//   { action: "enroll" }                      -> start enrollment, returns secret + QR URI + backup codes
//   { action: "verify", code: "123456" }      -> verify enrollment code, activates 2FA
//   { action: "disable", code: "123456" }     -> disable 2FA (requires valid TOTP or backup code)
//   {}                                        -> defaults to enroll
export const POST = withRoute("POST /api/security/2fa", handlePOST);
async function handlePOST(req: Request) {
  try {
    await ensureHydrated();
  } catch (err) {
    log.error({ err }, "[security/2fa] hydration not ready");
    return apiServiceUnavailable("数据初始化中，请稍后重试");
  }
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const parsed = await parseBody(req, TwoFactorManageRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const { code } = parsed.data;

  const dbWriteErrorResponse = (err: unknown) => {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "两步验证状态已被并发修改，请刷新后重试");
    }
    log.error({ err, userId: u.id, action }, "[security/2fa] DB write failed");
    return apiServiceUnavailable("两步验证服务暂时不可用，请稍后重试");
  };
  const action = parsed.data.action ?? "enroll";
  const lockedResponse = () =>
    apiError(429, "rate_limited", "验证码失败次数过多，请 15 分钟后重试", { locked: true });

  switch (action) {
    case "enroll": {
      // Start enrollment: generate TOTP secret + backup codes
      let result: Awaited<ReturnType<typeof start2FAEnrollment>>;
      try {
        result = await start2FAEnrollment(u.id, u.email);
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
      // Verify enrollment code and activate 2FA
      if (!code || !/^\d{6}$/.test(code.trim())) {
        return apiBadRequest("请输入 6 位验证码");
      }
      if (is2FAVerificationLocked(u.id)) {
        return lockedResponse();
      }
      let ok: boolean;
      try {
        ok = await verify2FAEnrollment(u.id, code.trim());
      } catch (err) {
        return dbWriteErrorResponse(err);
      }
      if (!ok) {
        if (is2FAVerificationLocked(u.id)) {
          return lockedResponse();
        }
        return apiError(400, "twofa_invalid", "验证码不正确，请重试");
      }
      recordAudit({
        actorId: u.id,
        actor: u.name,
        action: "security.2fa_enable",
        target: "两步验证",
        detail: "启用 TOTP 两步验证",
      });
      return NextResponse.json({
        action: "verify",
        enabled: true,
        message: "两步验证已成功开启。",
      });
    }

    case "disable": {
      // Disable 2FA (require verification)
      if (!code) {
        return apiBadRequest("关闭两步验证需要验证码");
      }
      if (is2FAVerificationLocked(u.id)) {
        return lockedResponse();
      }
      let ok: boolean;
      let tf: Awaited<ReturnType<typeof disable2FA>> | undefined;
      try {
        ok = await verify2FALogin(u.id, code.trim());
        if (ok) tf = await disable2FA(u.id);
      } catch (err) {
        return dbWriteErrorResponse(err);
      }
      if (!ok || !tf) {
        if (is2FAVerificationLocked(u.id)) {
          return lockedResponse();
        }
        return apiError(400, "twofa_invalid", "验证码不正确");
      }
      recordAudit({
        actorId: u.id,
        actor: u.name,
        action: "security.2fa_disable",
        target: "两步验证",
        detail: "关闭 TOTP 两步验证",
      });
      return NextResponse.json({
        action: "disable",
        twoFactor: tf,
        message: "两步验证已关闭。",
      });
    }

    default:
      return apiBadRequest("未知操作");
  }
}
