import { NextResponse } from "next/server";
import {
  listNotifications,
  markAllRead,
  unreadCount,
} from "@/lib/notifications/store";
import { getRequestUser } from "@/lib/auth/guard";
import { NotificationActionRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// GET /api/notifications?limit=  (current user's inbox only)
export async function GET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const limit = new URL(req.url).searchParams.get("limit");
  return NextResponse.json({
    notifications: listNotifications(u.id, limit ? parseInt(limit, 10) : undefined),
    unread: unreadCount(u.id),
  });
}

// POST /api/notifications  { action: "markAllRead" }
export async function POST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const parsed = await parseBody(req, NotificationActionRequest);
  if (!parsed.ok) return parsed.response;
  markAllRead(u.id);
  return NextResponse.json({ ok: true, unread: 0 });
}
