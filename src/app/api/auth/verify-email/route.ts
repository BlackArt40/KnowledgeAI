import { NextResponse } from "next/server";
import { verifyEmail } from "@/lib/auth/email-verify";
import { recordAudit } from "@/lib/security/audit";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { VerifyEmailRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiServiceUnavailable } from "@/lib/http/errors";
import { log } from "@/lib/observability/log";
export const dynamic = "force-dynamic";

// POST /api/auth/verify-email { token }
// Consumes the verification token from the emailed link and marks the
// inbox verified (single-use; re-issuing supersedes any older token).
export const POST = withRoute("POST /api/auth/verify-email", handlePOST);
async function handlePOST(req: Request) {
  const parsed = await parseBody(req, VerifyEmailRequest);
  if (!parsed.ok) return parsed.response;
  const { token } = parsed.data;

  let result: Awaited<ReturnType<typeof verifyEmail>>;
  try {
    result = await verifyEmail(token);
  } catch (err) {
    log.error({ err }, "[auth/verify-email] DB write failed");
    return apiServiceUnavailable("邮箱验证暂时不可用，请稍后重试");
  }
  if ("error" in result) {
    return apiBadRequest(result.error);
  }

  const info = clientInfoFromRequest(req);
  recordAudit({
    actorId: result.userId,
    actor: result.email,
    action: "auth.email_verified",
    target: "邮箱验证",
    detail: "验证邮箱成功",
    ip: info.ip,
  });
  return NextResponse.json({ ok: true, email: result.email });
}
