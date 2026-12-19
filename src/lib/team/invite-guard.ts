// Shared guard for /api/team/invite/accept|reject: auth + body + token signature
// + invited-email ownership. Keeps the two routes from drifting apart.
import { NextResponse } from "next/server";
import { getRequestIdentity, type RequestIdentity } from "@/lib/auth/guard";
import { InviteTokenRequest } from "@kai/shared/contracts/team";
import { parseBody } from "@/lib/http/body";
import { verifyInviteToken, type InvitePayload } from "./invite-token";
import { apiError, apiForbidden, apiUnauthorized } from "@/lib/http/errors";

export type InviteGuardResult =
  | { u: RequestIdentity; invite: InvitePayload }
  | { error: NextResponse };

export async function readInviteRequest(req: Request): Promise<InviteGuardResult> {
  // Identity only: the invitee does not belong to the workspace before accepting
  // (and may not belong to none at all), so tenant resolution must not gate this.
  const u = await getRequestIdentity(req);
  if (!u) return { error: apiUnauthorized("请先登录后再处理邀请") };

  const parsed = await parseBody(req, InviteTokenRequest);
  if (!parsed.ok) return { error: parsed.response };
  const { token } = parsed.data;

  const result = verifyInviteToken(token);
  if (!result.ok) {
    return {
      error:
        result.reason === "expired"
          ? apiError(410, "expired", "邀请链接已过期，请让管理员重新邀请")
          : apiError(400, "bad_request", "邀请链接无效"),
    };
  }
  if (result.payload.email !== u.email.toLowerCase()) {
    return { error: apiForbidden("该邀请不属于当前登录账号") };
  }
  return { u, invite: result.payload };
}
