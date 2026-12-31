import { withRoute } from "@/lib/http/route";
// Unbind an OAuth provider from the current account.
// DELETE /api/auth/oauth/link?provider=google
// Keeps the kai-token session; refuses when it would leave the account with
// no login method (no password and no other provider). Audited as
// `auth.oauth_unlink`.
import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import { getUserById } from "@/lib/auth/store";
import { unlinkOauthProvider } from "@/lib/auth/oauth-link";
import { recordAudit } from "@/lib/security/audit";
import { apiBadRequest, apiNotFound, apiServiceUnavailable } from "@/lib/http/errors";
import { log } from "@/lib/observability/log";
export const dynamic = "force-dynamic";

async function handleDELETE(req: Request) {
  const guard = await authorize(req);
  if (guard.error) return guard.error;

  const provider = new URL(req.url).searchParams.get("provider");
  if (!provider) {
    return apiBadRequest("缺少 provider 参数（google / github）");
  }

  const user = getUserById(guard.user.id);
  if (!user) return apiNotFound("用户不存在");

  let result: Awaited<ReturnType<typeof unlinkOauthProvider>>;
  try {
    result = await unlinkOauthProvider(user, provider);
  } catch (err) {
    log.error({ err, userId: user.id }, "[oauth/link] unlinkOauthProvider DB write failed");
    return apiServiceUnavailable("解绑暂时不可用，请稍后重试");
  }
  if ("error" in result) {
    return apiBadRequest(result.error);
  }

  recordAudit({
    actorId: user.id,
    actor: user.name,
    action: "auth.oauth_unlink",
    target: provider,
    detail: "解绑社交账号",
  });
  return NextResponse.json({ ok: true, oauthLinks: result.user.oauthLinks ?? {} });
}

export const DELETE = withRoute("api /api/auth/oauth/link DELETE", handleDELETE);
