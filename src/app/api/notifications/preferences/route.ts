import { NextResponse } from "next/server";
import { getPrefs, updatePrefs } from "@/lib/notifications/store";
import { getRequestUser } from "@/lib/auth/guard";
import { NotificationPrefsRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// GET /api/notifications/preferences  (current user's preferences)
export const GET = withRoute("GET /api/notifications/preferences", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  return NextResponse.json({ prefs: getPrefs(u.id) });
}

// PATCH /api/notifications/preferences  { emailDigest?, kbReady?, agentDone?, securityAlert?, teamActivity? }
export const PATCH = withRoute("PATCH /api/notifications/preferences", handlePATCH);
async function handlePATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, NotificationPrefsRequest);
  if (!parsed.ok) return parsed.response;
  const prefs = updatePrefs(u.id, parsed.data);
  return NextResponse.json({ prefs });
}
