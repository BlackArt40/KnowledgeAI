import { NextResponse } from "next/server";
import { issuePasswordReset } from "@/lib/auth/password-reset";
import { isEmailEnabled } from "@/lib/email";
import { authLink, demoLinksAllowed, enqueueEmailSend } from "@/lib/email/deliver";
import { emailRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { recordAudit } from "@/lib/security/audit";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { ForgotPasswordRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { log } from "@/lib/observability/log";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// POST /api/auth/forgot-password { email }
// Starts a password reset: issues a single-use token (30 min) and delivers
// it by email. Anti-enumeration: the response is identical whether or not
// the account exists.
//   - Mailer configured: enqueues an `email-send` job (fire-and-forget - the
//     queue retries transient failures with exponential backoff).
//   - Mailer unconfigured OUTSIDE production: the response body carries the
//     reset link so the flow stays testable without an email account. In
//     production the uniform response is kept (returning the link only for
//     existing accounts would be an enumeration oracle) - configure a mailer.
// Per-email throttle (auth-email dimension): the endpoint is unauthenticated
// and triggers an outbound email, so the IP tiers alone don't stop someone
// mail-bombing one inbox from many addresses.
export const POST = withRoute("POST /api/auth/forgot-password", handlePOST);
async function handlePOST(req: Request) {
  const parsed = await parseBody(req, ForgotPasswordRequest);
  if (!parsed.ok) return parsed.response;
  const { email } = parsed.data;

  const throttle = await emailRateLimit("reset", email);
  if (!throttle.allowed) {
    return rateLimitResponse(throttle, "auth-email");
  }

  const info = clientInfoFromRequest(req);
  // 令牌写库失败时同样返回统一响应：既不发放未持久化的链接，也不向探测者泄露账号是否存在。
  const token = await issuePasswordReset(email).catch((err: unknown) => {
    log.error({ err }, "[auth/forgot-password] issuePasswordReset DB write failed");
    return null;
  });

  if (token) {
    recordAudit({
      actorId: null,
      actor: email,
      action: "auth.password_reset_request",
      target: "密码重置",
      detail: "申请重置密码",
      ip: info.ip,
    });
    const url = authLink(req, "/reset-password", token);

    if (!isEmailEnabled()) {
      if (demoLinksAllowed()) {
        // Demo fallback: no mailer and not a production build - expose the
        // link directly so local flows stay testable.
        return NextResponse.json({ ok: true, demoResetUrl: url });
      }
      return NextResponse.json({ ok: true });
    }

    enqueueEmailSend({ to: email, url, kind: "reset" });
  }
  return NextResponse.json({ ok: true });
}
