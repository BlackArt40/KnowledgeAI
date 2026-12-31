import { NextResponse } from "next/server";
import { updatePrivacy } from "@/lib/security/store";
import { getRequestUser } from "@/lib/auth/guard";
import { PrivacySettingsRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiError, apiServiceUnavailable, apiUnauthorized } from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";
export const dynamic = "force-dynamic";
export const PATCH = withRoute("PATCH /api/security/privacy", handlePATCH);
async function handlePATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, PrivacySettingsRequest);
  if (!parsed.ok) return parsed.response;
  try {
    return NextResponse.json({ privacy: await updatePrivacy(u.id, parsed.data) });
  } catch (err) {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "隐私设置已被并发修改，请刷新后重试");
    }
    log.error({ err, userId: u.id }, "[security/privacy] updatePrivacy DB write failed");
    return apiServiceUnavailable("隐私设置保存暂时不可用，请稍后重试");
  }
}
