import { NextResponse } from "next/server";
import { issueEmailVerification } from "@/lib/auth/email-verify";
import { isEmailEnabled } from "@/lib/email";
import { authLink, demoLinksAllowed, enqueueEmailSend } from "@/lib/email/deliver";
import { emailRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { recordAudit } from "@/lib/security/audit";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { ResendVerificationRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { log } from "@/lib/observability/log";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// POST /api/auth/verify-email/resend { email }
// Issues a fresh verification token and re-delivers the email. Anti-
// enumeration: unknown / already-verified accounts get the same generic
// response; demo links are body-carried only outside production (same
// enumeration reasoning as forgot-password). Per-email throttle: see the
// forgot-password route - same unauthenticated mail-trigger shape.
export const POST = withRoute("POST /api/auth/verify-email/resend", handlePOST);
async function handlePOST(req: Request) {
  const parsed = await parseBody(req, ResendVerificationRequest);
  if (!parsed.ok) return parsed.response;
  const { email } = parsed.data;

  const throttle = await emailRateLimit("verify", email);
  if (!throttle.allowed) {
    return rateLimitResponse(throttle, "auth-email");
  }

  const info = clientInfoFromRequest(req);
  // 同 forgot-password：写库失败保持统一响应，避免反枚举接口泄露邮箱存在性。
  const token = await issueEmailVerification(email).catch((err: unknown) => {
    log.error({ err }, "[auth/verify-email/resend] issueEmailVerification DB write failed");
    return null;
  });

  if (token) {
    recordAudit({
      actorId: null,
      actor: email,
      action: "auth.email_verify_request",
      target: "邮箱验证",
      detail: "重新发送验证邮件",
      ip: info.ip,
    });
    const url = authLink(req, "/verify-email", token);

    if (!isEmailEnabled()) {
      if (demoLinksAllowed()) {
        return NextResponse.json({ ok: true, demoVerifyUrl: url });
      }
      return NextResponse.json({ ok: true });
    }

    enqueueEmailSend({ to: email, url, kind: "verify" });
  }
  return NextResponse.json({ ok: true });
}
