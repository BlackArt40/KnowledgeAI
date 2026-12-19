import { NextResponse } from "next/server";
import { createUser, sanitize } from "@/lib/auth/store";
import { getConfig } from "@/lib/admin/store";
import { createToken } from "@/lib/auth/session";
import { issueEmailVerification } from "@/lib/auth/email-verify";
import { addSession, recordLogin } from "@/lib/security/store";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { ensurePersonalWorkspace } from "@/lib/workspace/store";
import { isEmailEnabled } from "@/lib/email";
import { authLink, demoLinksAllowed, enqueueEmailSend } from "@/lib/email/deliver";
import { RegisterRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { apiError } from "@/lib/http/errors";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";

// POST /api/auth/register { name, email, password }
export const POST = withRoute("POST /api/auth/register", handlePOST);
async function handlePOST(req: Request) {
  const parsed = await parseBody(req, RegisterRequest);
  if (!parsed.ok) return parsed.response;
  // Check if registration is allowed (admin config).
  if (!getConfig().allowSignup) {
    return apiError(403, "registration_disabled", "管理员已关闭新用户注册");
  }

  const { name, email, password } = parsed.data;

  const result = await createUser(name, email, password, "editor");
  if ("error" in result) {
    return apiError(409, "conflict", result.error);
  }

  // F4: a self-registered account gets its OWN tenant. Without this the
  // account resolved to `ws_default` and could read the default
  // organization's non-private knowledge bases.
  ensurePersonalWorkspace({
    ownerId: result.id,
    ownerEmail: result.email,
    ownerName: result.name,
  });

  // P1-3: register the session + tie the JWT jti to it (consistent with the
  // login flow) so "注销设备" revokes this token too.
  const info = clientInfoFromRequest(req);
  const sessions = addSession(result.id, info);
  recordLogin(result.id, { device: info.device, ip: info.ip, location: info.location, success: true });

  const token = await createToken({
    id: result.id,
    email: result.email,
    name: result.name,
    role: result.role,
  }, 7 * 86400, { jti: sessions[0]?.id });

  // P8: issue + deliver the email-verification link. This is a SOFT gate -
  // signup fully succeeds (session issued) and verification proves inbox
  // ownership as a trust signal. Demo mode (no mailer) returns the link in
  // the response outside production (demoLinksAllowed - same enumeration
  // reasoning as forgot-password; the just-registered caller is the account
  // owner, but the gate keeps the rule uniform).
  let needsVerification = false;
  let demoVerifyUrl: string | undefined;
  const verifyToken = await issueEmailVerification(result.email);
  if (verifyToken) {
    needsVerification = true;
    const verifyUrl = authLink(req, "/verify-email", verifyToken);
    if (!isEmailEnabled()) {
      if (demoLinksAllowed()) {
        demoVerifyUrl = verifyUrl;
      }
    } else {
      enqueueEmailSend({ to: result.email, url: verifyUrl, kind: "verify" });
    }
  }

  const res = NextResponse.json(
    { user: sanitize(result), token, needsVerification, ...(demoVerifyUrl ? { demoVerifyUrl } : {}) },
    { status: 201 }
  );
  res.cookies.set("kai-token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 7 * 86400,
    path: "/",
  });
  return res;
}
