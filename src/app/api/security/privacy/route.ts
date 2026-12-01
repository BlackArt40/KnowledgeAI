import { NextResponse } from "next/server";
import { updatePrivacy } from "@/lib/security/store";
import { getRequestUser } from "@/lib/auth/guard";
import { PrivacySettingsRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";
export async function PATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const parsed = await parseBody(req, PrivacySettingsRequest);
  if (!parsed.ok) return parsed.response;
  return NextResponse.json({ privacy: updatePrivacy(u.id, parsed.data) });
}
