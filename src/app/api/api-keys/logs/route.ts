import { NextResponse } from "next/server";
import { listLogs } from "@/lib/api-keys/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// GET /api/api-keys/logs - current user's call logs only
export const GET = withRoute("GET /api/api-keys/logs", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  return NextResponse.json({ logs: listLogs(u.id) });
}
