import { NextResponse } from "next/server";
import { revokeSession } from "@/lib/security/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";
type HandleCtx = { params: Promise<{ id: string }> };
export const DELETE = withRoute("DELETE /api/security/sessions/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: HandleCtx) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  return NextResponse.json({ sessions: revokeSession(u.id, id) });
}
