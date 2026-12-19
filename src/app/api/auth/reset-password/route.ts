import { NextResponse } from "next/server";
import { resetPassword } from "@/lib/auth/password-reset";
import { recordAudit } from "@/lib/security/audit";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { ResetPasswordRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// POST /api/auth/reset-password { token, password }
// Consumes the reset token: rehashes the password, clears the token,
// revokes every session (forced re-login) and lifts any login lockout.
export const POST = withRoute("POST /api/auth/reset-password", handlePOST);
async function handlePOST(req: Request) {
  const parsed = await parseBody(req, ResetPasswordRequest);
  if (!parsed.ok) return parsed.response;
  const { token, password } = parsed.data;

  const result = await resetPassword(token, password);
  if ("error" in result) {
    return apiBadRequest(result.error);
  }

  const info = clientInfoFromRequest(req);
  recordAudit({
    actorId: result.userId,
    actor: result.name,
    action: "auth.password_reset",
    target: "密码重置",
    detail: `修改密码（会话已全部失效） · ${info.ip}`,
    ip: info.ip,
  });

  return NextResponse.json({ ok: true });
}