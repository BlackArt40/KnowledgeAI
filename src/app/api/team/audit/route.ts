import { NextResponse } from "next/server";
import { listAudit } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// GET /api/team/audit  (owner/admin only)
export const GET = withRoute("GET /api/team/audit", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  if (!can(u.role, "member.manage")) {
    return apiForbidden();
  }
  // P2: audit list is now bounded like /api/admin/audit (previously unbounded).
  return NextResponse.json({ audit: listAudit().slice(0, 200) });
}
