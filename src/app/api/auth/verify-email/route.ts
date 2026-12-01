import { NextResponse } from "next/server";
import { verifyEmail } from "@/lib/auth/email-verify";
import { recordAudit } from "@/lib/security/audit";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { VerifyEmailRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

// POST /api/auth/verify-email { token }
// Consumes the verification token from the emailed link and marks the
// inbox verified (single-use; re-issuing supersedes any older token).
export async function POST(req: Request) {
  const parsed = await parseBody(req, VerifyEmailRequest);
  if (!parsed.ok) return parsed.response;
  const { token } = parsed.data;

  const result = await verifyEmail(token);
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: 400 });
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
