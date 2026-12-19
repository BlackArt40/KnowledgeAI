import { NextResponse } from "next/server";
import { getTask, recordShareView, verifyPassword } from "@/lib/agent/store";
import { publicShareRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { clientIpFromHeaders } from "@/lib/security/client-ip";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiError, apiNotFound } from "@/lib/http/errors";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// GET /api/agent/public/[id] - public read-only view of a finished report.
// Criterion #2: enforces share link permissions (expiry / password / view limit).
//   - No shareConfig configured  -> 403 (default-deny, including legacy tasks)
//   - shareConfig.enabled === false -> 403 (sharing disabled)
//   - shareConfig.enabled === true  -> check expiry (410) / password (401) / views (403)
export const GET = withRoute("GET /api/agent/public/[id]", handleGET);
async function handleGET(req: Request, { params }: Params) {
  // Public + password-protected: rate-limit before any lookup so tokens cannot
  // be enumerated and passwords cannot be brute-forced.
  const rl = await publicShareRateLimit(clientIpFromHeaders(req.headers));
  if (!rl.allowed) return rateLimitResponse(rl, "share");
  const { id } = await params;
  const task = getTask(id);
  if (!task) return apiNotFound("报告不存在");
  if (task.status !== "done") return apiBadRequest("报告尚未完成");

  const cfg = task.shareConfig;
  if (!cfg || cfg.enabled !== true) {
    return apiError(403, "disabled", "分享链接已关闭");
  }
  if (cfg.expiresAt && Date.now() > cfg.expiresAt) {
    return apiError(410, "expired", "分享链接已过期");
  }
  if (cfg.passwordHash) {
    // F13: header only. The `?password=` query fallback leaked the share
    // password into access logs, Referer headers and browser history; the
    // share page (src/app/r/[id]/page.tsx) already sends the header.
    const pwd = req.headers.get("x-share-password") ?? "";
    if (!verifyPassword(pwd, cfg.passwordHash)) {
      return apiError(401, "needPassword", "需要访问密码");
    }
  }
  if (cfg.maxViews !== undefined && cfg.views >= cfg.maxViews) {
    return apiError(403, "exhausted", "访问次数已用尽");
  }
  recordShareView(id);

  return NextResponse.json({
    topic: task.topic,
    report: task.report,
    citations: task.citations,
    comments: task.comments ?? [],
    outputFormat: task.outputFormat,
    durationMs: task.durationMs,
    createdAt: task.createdAt,
    protected: !!(cfg && cfg.enabled),
    views: cfg?.views ?? 0,
  });
}
