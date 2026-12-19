import { NextResponse } from "next/server";
import { revokeAllSessions } from "@/lib/security/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";
export const DELETE = withRoute("DELETE /api/security/sessions", handleDELETE);
async function handleDELETE(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  return NextResponse.json({ sessions: revokeAllSessions(u.id) });
}
