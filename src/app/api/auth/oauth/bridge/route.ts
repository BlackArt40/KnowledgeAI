// ---------------------------------------------------------------------------
// OAuth bridge - mint a kai-token session after a successful Auth.js
// provider dance (login mode), or link the identity to the current user
// (bind mode, when a kai-token session is already present - settings page
// "绑定").
//
// Flow: login page button -> /api/auth/signin/{google,github}?callbackUrl=
// /api/auth/oauth/bridge -> provider authorize -> Auth.js callback ->
// redirect to this route -> resolve/link user -> kai-token cookie -> redirect
// to the requested callback (default /dashboard). Every terminal redirect
// expires the Auth.js relay cookie so kai-token is the only browser session.
//
// 2FA note: OAuth provider MFA is trusted as the authentication factor, so
// OAuth logins skip the app-level TOTP step (and the admin forced-enrollment
// gate). See docs/archive/design-and-implementation-log.md 十五·二十一.
// ---------------------------------------------------------------------------

import { NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { createToken } from "@/lib/auth/session";
import { getAuthSecret } from "@/lib/secrets";
import { getUserById } from "@/lib/auth/store";
import { upsertOauthUser, linkOauthToUser, type OAuthProfile } from "@/lib/auth/oauth-link";
import { getRequestUser } from "@/lib/auth/guard";
import { addSession, recordLogin } from "@/lib/security/store";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { recordAudit } from "@/lib/security/audit";
import { notify } from "@/lib/notifications/store";
import { log } from "@/lib/observability/log";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

/** Validate the `cb` redirect target - only same-origin relative paths.
 *  Rejects backslashes (WHATWG URL treats `/\evil.com` as protocol-relative
 *  for http/https) and re-checks the resolved origin as defense in depth. */
function safeCallback(req: Request, fallback: string): string {
  const reqUrl = new URL(req.url);
  const cb = reqUrl.searchParams.get("cb");
  if (!cb || !cb.startsWith("/") || cb.startsWith("//") || cb.includes("\\")) return fallback;
  try {
    const resolved = new URL(cb, reqUrl);
    if (resolved.origin !== reqUrl.origin) return fallback;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

/** Redirect and burn the Auth.js relay session cookie (both plain and
 *  `__Secure-` names, matching Auth.js's host-only + path=/ defaults). */
function redirectClearingAuthJs(target: URL): NextResponse {
  const res = NextResponse.redirect(target);
  const base = { httpOnly: true, sameSite: "lax" as const, path: "/", maxAge: 0, expires: new Date(0) };
  res.cookies.set("authjs.session-token", "", { ...base, secure: false });
  res.cookies.set("__Secure-authjs.session-token", "", { ...base, secure: true });
  return res;
}

export const GET = withRoute("GET /api/auth/oauth/bridge", handleGET);
async function handleGET(req: Request) {
  // Read the Auth.js JWT (encrypted, carries the oauthProvider claims set by
  // the jwt callback) - this route is the post-dance redirect target, so the
  // authjs.session-token cookie is present here. getToken() keeps its default
  // secure-cookie inference (AUTH_URL https vs request origin). Secret must be
  // explicit: getToken() env-inference requires AUTH_SECRET in the process env,
  // which is not guaranteed (the app falls back to the dev secret otherwise).
  const authJsToken = await getToken({
    req,
    secret: getAuthSecret("dev-secret-change-in-production"),
  });
  const info = clientInfoFromRequest(req);
  const login = () => new URL(`/login?error=oauth_failed`, req.url);

  const profile: OAuthProfile | null = authJsToken?.oauthProvider
    ? {
        provider: authJsToken.oauthProvider as OAuthProfile["provider"],
        providerUserId: authJsToken.oauthProviderId ?? "",
        email: authJsToken.email ?? "",
        name: authJsToken.name ?? "",
      }
    : null;

  if (!profile || !profile.providerUserId || !profile.email) {
    log.warn({ requestId: info.ip }, "[oauth] bridge: missing session identity");
    return redirectClearingAuthJs(login());
  }

  // ── Bind mode: existing kai-token session = linking from settings ───────
  const current = await getRequestUser(req);
  if (current) {
    const target = getUserById(current.id);
    if (!target) return redirectClearingAuthJs(login());
    let result: Awaited<ReturnType<typeof linkOauthToUser>>;
    try {
      result = await linkOauthToUser(target, profile);
    } catch (err) {
      log.error({ err, userId: target.id }, "[oauth] bridge linkOauthToUser DB write failed");
      return redirectClearingAuthJs(new URL("/login?error=oauth_link_failed", req.url));
    }
    if ("error" in result) {
      recordAudit({
        actorId: target.id,
        actor: target.name,
        action: "auth.oauth_link_failed",
        target: profile.provider,
        detail: result.error,
        ip: info.ip,
      });
      return redirectClearingAuthJs(new URL(`/login?error=oauth_link_conflict`, req.url));
    }
    recordAudit({
      actorId: target.id,
      actor: target.name,
      action: "auth.oauth_link",
      target: profile.provider,
      detail: `已绑定 ${profile.email}`,
      ip: info.ip,
    });
    log.info({ provider: profile.provider }, "[oauth] provider linked to existing user");
    return redirectClearingAuthJs(new URL(safeCallback(req, "/settings?tab=security"), req.url));
  }

  // ── Login mode: resolve (existing link / email match / auto-create) ─────
  let result: Awaited<ReturnType<typeof upsertOauthUser>>;
  try {
    result = await upsertOauthUser(profile);
  } catch (err) {
    log.error({ err }, "[oauth] bridge upsertOauthUser DB write failed");
    return redirectClearingAuthJs(login());
  }
  if ("error" in result) {
    recordAudit({
      actorId: null,
      actor: profile.email,
      action: "auth.oauth_login_failed",
      target: profile.provider,
      detail: result.error,
      ip: info.ip,
    });
    return redirectClearingAuthJs(login());
  }
  const user = result.user;
  user.lastLoginAt = Date.now();

  // Tie the JWT's jti to the session record so revoking this session
  // from settings immediately invalidates the token.
  let sessions: Awaited<ReturnType<typeof addSession>>;
  try {
    sessions = await addSession(user.id, info);
    await recordLogin(user.id, { device: info.device, ip: info.ip, location: info.location, success: true });
  } catch (err) {
    log.error({ err, userId: user.id }, "[oauth] bridge session DB write failed");
    return redirectClearingAuthJs(login());
  }
  recordAudit({
    actorId: user.id,
    actor: user.name,
    action: "auth.oauth_login_success",
    target: profile.provider,
    detail: `${result.created ? "自动创建账号" : "登录"} · ${info.device} · ${info.ip}`,
    ip: info.ip,
  });
  notify(
    user.id,
    "securityAlert",
    "检测到新登录",
    `${user.name} 通过 ${profile.provider === "google" ? "Google" : "GitHub"} 登录了账号，IP: ${info.ip}。`,
    "/settings"
  );

  const token = await createToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  }, 7 * 86400, { jti: sessions[0]?.id });

  const res = redirectClearingAuthJs(new URL(safeCallback(req, "/dashboard"), req.url));
  res.cookies.set("kai-token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 7 * 86400,
    path: "/",
  });
  return res;
}
