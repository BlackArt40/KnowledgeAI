import { NextResponse } from "next/server";
import {
  listNotifications,
  markAllRead,
  unreadCount,
} from "@/lib/notifications/store";
import { getRequestUser } from "@/lib/auth/guard";
import { NotificationActionRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/notifications?limit=  (current user's inbox only)
export const GET = withRoute("GET /api/notifications", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const limit = new URL(req.url).searchParams.get("limit");
  return NextResponse.json({
    notifications: listNotifications(u.id, limit ? parseInt(limit, 10) : undefined),
    unread: unreadCount(u.id),
  });
}

// POST /api/notifications  { action: "markAllRead" }
export const POST = withRoute("POST /api/notifications", handlePOST);
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, NotificationActionRequest);
  if (!parsed.ok) return parsed.response;
  markAllRead(u.id);
  return NextResponse.json({ ok: true, unread: 0 });
}
