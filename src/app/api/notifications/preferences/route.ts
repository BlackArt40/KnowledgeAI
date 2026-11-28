import { NextResponse } from "next/server";
import { getPrefs, updatePrefs } from "@/lib/notifications/store";
import { getRequestUser } from "@/lib/auth/guard";
import { NotificationPrefsRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

// GET /api/notifications/preferences  (current user's preferences)
export async function GET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  return NextResponse.json({ prefs: getPrefs(u.id) });
}

// PATCH /api/notifications/preferences  { emailDigest?, kbReady?, agentDone?, securityAlert?, teamActivity? }
export async function PATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const parsed = await parseBody(req, NotificationPrefsRequest);
  if (!parsed.ok) return parsed.response;
  const prefs = updatePrefs(u.id, parsed.data);
  return NextResponse.json({ prefs });
}
