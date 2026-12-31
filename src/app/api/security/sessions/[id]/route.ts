import { NextResponse } from "next/server";
import { revokeSession } from "@/lib/security/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiError, apiServiceUnavailable, apiUnauthorized } from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";
export const dynamic = "force-dynamic";
type HandleCtx = { params: Promise<{ id: string }> };
export const DELETE = withRoute("DELETE /api/security/sessions/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: HandleCtx) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  try {
    return NextResponse.json({ sessions: await revokeSession(u.id, id) });
  } catch (err) {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "会话列表已被并发修改，请刷新后重试");
    }
    log.error({ err, userId: u.id, sessionId: id }, "[security/sessions] revokeSession DB write failed");
    return apiServiceUnavailable("会话注销暂时不可用，请稍后重试");
  }
}
