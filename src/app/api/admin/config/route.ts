import { NextResponse } from "next/server";
import { getConfig, updateConfig } from "@/lib/admin/store";
import { getProviderStatus, getEnabledCount } from "@/lib/providers/status";
import { authorize } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { SystemConfigRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";

export const GET = withRoute("GET /api/admin/config", handleGET);
async function handleGET(req: Request) {
  const guard = await authorize(req, { platform: true, minRole: "admin" });
  if (guard.error) return guard.error;
  const cfg = getConfig();
  return NextResponse.json({
    ...cfg,
    // rateLimitPerMin is enforced by middleware (Edge runtime) which reads
    // from env, not from this in-memory config. Surface the actual env value.
    rateLimitPerMin: parseInt(process.env.RATE_LIMIT_PER_MIN || "200", 10),
    rateLimitEnvControlled: true,
    providers: await getProviderStatus(),
    providerSummary: await getEnabledCount(),
  });
}

export const PATCH = withRoute("PATCH /api/admin/config", handlePATCH);
async function handlePATCH(req: Request) {
  const guard = await authorize(req, { platform: true, minRole: "admin" });
  if (guard.error) return guard.error;
  const parsed = await parseBody(req, SystemConfigRequest);
  if (!parsed.ok) return parsed.response;
  // 契约只保留 SystemConfig 的字段，provider 派生字段（providers /
  // providerSummary）会被剔除，因此 PATCH 不可能覆盖它们。
  const cfg = updateConfig(parsed.data);
  recordAudit({
    actorId: guard.user.id,
    actor: guard.user.name,
    action: "admin.config_update",
    target: "系统配置",
    detail: `更新配置字段：${Object.keys(parsed.data).join("、") || "（空）"}`,
  });
  return NextResponse.json({
    config: { ...cfg, rateLimitPerMin: parseInt(process.env.RATE_LIMIT_PER_MIN || "200", 10), rateLimitEnvControlled: true },
    providers: await getProviderStatus(),
    providerSummary: await getEnabledCount(),
  });
}
