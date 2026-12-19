import { NextResponse } from "next/server";
import { readInviteRequest } from "@/lib/team/invite-guard";
import { removeInvitedMemberByEmail } from "@/lib/team/store";
import { releaseInviteSeat } from "@/lib/team/invite-seats";
import { apiError, apiInternalError } from "@/lib/http/errors";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// POST /api/team/invite/reject { token }
// Drops the pending member row. Active members are never touched; rejecting an
// already-accepted invite is a no-op error (the member is active).
export const POST = withRoute("POST /api/team/invite/reject", handlePOST);
async function handlePOST(req: Request) {
  const guard = await readInviteRequest(req);
  if ("error" in guard) return guard.error;
  const { u, invite } = guard;

  let removed: boolean;
  try {
    removed = await removeInvitedMemberByEmail(invite.email, u.name);
  } catch {
    // P1-2：DB 删除失败时保留邀请，返回 5xx 可重试。
    return apiInternalError("操作失败，请稍后重试");
  }
  if (!removed) {
    return apiError(409, "conflict", "没有待处理的邀请（可能已接受）");
  }
  releaseInviteSeat(invite.workspaceId, invite.email);
  return NextResponse.json({ ok: true });
}
