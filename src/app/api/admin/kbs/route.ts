import { NextResponse } from "next/server";
import { listKbs } from "@/lib/admin/store";
import { authorize } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";
export const GET = withRoute("GET /api/admin/kbs", handleGET);
async function handleGET(req: Request) {
  const guard = await authorize(req, { platform: true, minRole: "admin" });
  if (guard.error) return guard.error;
  return NextResponse.json({ kbs: listKbs() });
}
