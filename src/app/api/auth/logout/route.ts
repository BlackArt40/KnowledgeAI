import { NextResponse } from "next/server";
import { revokeJti, verifyTokenClaims } from "@/lib/auth/session";
import { getUserById } from "@/lib/auth/store";
import { revokeSession } from "@/lib/security/store";
import { recordAudit } from "@/lib/security/audit";
import { clientIpFromHeaders } from "@/lib/security/client-ip";
import { readRequestCookie } from "@/lib/http/cookies";
import { withRoute } from "@/lib/http/route";
import { log } from "@/lib/observability/log";
export const dynamic = "force-dynamic";

/** Extract the JWT from cookie (kai-token) or Authorization: Bearer header. */
function extractToken(req: Request): string | null {
  const cookieToken = readRequestCookie(req, "kai-token");
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  return cookieToken || bearerToken;
}

// POST /api/auth/logout - end the current session for real.
//
// The session cookie is httpOnly, so the client cannot clear it with
// document.cookie: "退出登录" used to only drop the localStorage copy and
// navigate, leaving the 7-day JWT valid server-side. Logout must therefore go
// through the server.
//
// Order matters: blacklist the jti first (works even when this instance holds
// no session record - e.g. right after a restart), then drop the record.
async function handlePOST(req: Request) {
  const token = extractToken(req);
  const claims = token ? await verifyTokenClaims(token) : null;

  if (claims) {
    if (claims.jti) {
      revokeJti(claims.jti);
      await revokeSession(claims.id, claims.jti).catch((err) => {
        // jti is already blacklisted above, so logout still terminates this JWT;
        // only the session-list row removal failed to persist.
        log.error({ err, userId: claims.id }, "[auth/logout] revokeSession DB write failed");
      });
    }
    const user = getUserById(claims.id);
    const ip = clientIpFromHeaders(req.headers);
    recordAudit({
      actorId: claims.id,
      actor: user?.name ?? claims.name,
      action: "auth.logout",
      target: "登出",
      detail: "用户主动退出登录",
      ip: ip === "unknown" ? null : ip,
    });
  }

  // Idempotent: without a (valid) session there is nothing to revoke, but the
  // stale cookie still has to go.
  const res = NextResponse.json({ ok: true });
  // Same attributes as the login route - a deletion cookie must match the
  // original name + path (the rest is echoed for consistency).
  res.cookies.set("kai-token", "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
  return res;
}

export const POST = withRoute("POST /api/auth/logout", handlePOST);
