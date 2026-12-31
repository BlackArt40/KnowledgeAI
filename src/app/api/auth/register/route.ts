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
import { apiError, apiServiceUnavailable } from "@/lib/http/errors";
import { log } from "@/lib/observability/log";
import { UserVersionConflictError } from "@/lib/db/persist";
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

  let result: Awaited<ReturnType<typeof createUser>>;
  try {
    result = await createUser(name, email, password, "editor");
  } catch (err) {
    log.error({ err }, "[auth/register] createUser DB write failed");
    return apiServiceUnavailable("注册服务暂时不可用，请稍后重试");
  }
  if ("error" in result) {
    return apiError(409, "conflict", result.error);
  }

  // A self-registered account gets its OWN tenant. Without this the
  // account resolved to `ws_default` and could read the default
  // organization's non-private knowledge bases.
  ensurePersonalWorkspace({
    ownerId: result.id,
    ownerEmail: result.email,
    ownerName: result.name,
  });

  // Register the session + tie the JWT jti to it (consistent with the
  // login flow) so "注销设备" revokes this token too.
  const info = clientInfoFromRequest(req);
  let sessions: Awaited<ReturnType<typeof addSession>>;
  try {
    sessions = await addSession(result.id, info);
    await recordLogin(result.id, { device: info.device, ip: info.ip, location: info.location, success: true });
  } catch (err) {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "会话创建发生并发冲突，请重试");
    }
    log.error({ err, userId: result.id }, "[auth/register] initial session DB write failed");
    return apiServiceUnavailable("登录会话创建暂时不可用，请稍后重试");
  }

  const token = await createToken({
    id: result.id,
    email: result.email,
    name: result.name,
    role: result.role,
  }, 7 * 86400, { jti: sessions[0]?.id });

  // Issue + deliver the email-verification link. This is a SOFT gate -
  // signup fully succeeds (session issued) and verification proves inbox
  // ownership as a trust signal. Demo mode (no mailer) returns the link in
  // the response outside production (demoLinksAllowed - same enumeration
  // reasoning as forgot-password; the just-registered caller is the account
  // owner, but the gate keeps the rule uniform).
  let needsVerification = false;
  let demoVerifyUrl: string | undefined;
  // 软门控：账号已建库成功，验证邮件令牌写库失败不拖垮注册（用户可稍后重发验证邮件）。
  const verifyToken = await issueEmailVerification(result.email).catch((err) => {
    log.error({ err, userId: result.id }, "[auth/register] issueEmailVerification failed");
    return null;
  });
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
