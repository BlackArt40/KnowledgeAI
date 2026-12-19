import { NextResponse } from "next/server";
import { listUsers } from "@/lib/admin/store";
import { requireRoleJwt as requireRole } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";
export const GET = withRoute("GET /api/admin/users", handleGET);
async function handleGET(req: Request) {
  const guard = await requireRole(req, ["owner", "admin"]);
  if (guard.error) return guard.error;
  return NextResponse.json({ users: listUsers() });
}
