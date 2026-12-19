import { NextResponse } from "next/server";
import { updatePrivacy } from "@/lib/security/store";
import { getRequestUser } from "@/lib/auth/guard";
import { PrivacySettingsRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";
export const PATCH = withRoute("PATCH /api/security/privacy", handlePATCH);
async function handlePATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, PrivacySettingsRequest);
  if (!parsed.ok) return parsed.response;
  return NextResponse.json({ privacy: updatePrivacy(u.id, parsed.data) });
}
