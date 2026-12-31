import { NextResponse } from "next/server";
import { getSecurity, ensureCurrentSession, runRetentionCleanup, is2FARequiredForRole } from "@/lib/security/store";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";
import { log } from "@/lib/observability/log";
export const dynamic = "force-dynamic";
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  // Make sure the current browser session is represented even if the
  // in-memory store was reset (e.g. dev server restart).
  await ensureCurrentSession(u.id, clientInfoFromRequest(req)).catch((err) => {
    log.error({ err, userId: u.id }, "[security] ensureCurrentSession DB write failed");
  });
  // Run data-retention cleanup: delete conversations and login history
  // Older than the user's configured retention period. DB delete is
  // awaited; a failure must not break the settings read (retry next time).
  await runRetentionCleanup(u.id).catch(() => {});
  return NextResponse.json({ ...getSecurity(u.id), twoFactorRequired: is2FARequiredForRole(u.role) });
}

// Route-level tracing + SLI metrics.
export const GET = withRoute("GET /api/security", handleGET);
