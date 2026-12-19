import { NextResponse } from "next/server";
import { requireRoleJwt as requireRole } from "@/lib/auth/guard";
import { listAllKbs } from "@/lib/kb/store";
import { getActiveUploadIds } from "@/lib/upload/store";
import { runCleanup } from "@/lib/storage/cleanup";
import { trimAudit } from "@/lib/security/audit";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// POST /api/admin/cleanup
// Triggers a manual cleanup of orphaned temp files. Admin/Owner only.
// P3-4: also enforces the audit-log retention policy (AUDIT_RETENTION_DAYS).
export const POST = withRoute("POST /api/admin/cleanup", handlePOST);
async function handlePOST(req: Request) {
  const guard = await requireRole(req, ["owner", "admin"]);
  if (guard.error) return guard.error;

  const activeKbIds = new Set(listAllKbs().map((kb) => kb.id));
  const activeUploadIds = getActiveUploadIds();

  const stats = await runCleanup(activeKbIds, activeUploadIds);
  const trimmedAudit = trimAudit();

  return NextResponse.json({
    ...stats,
    freedMB: +(stats.freedBytes / 1024 / 1024).toFixed(2),
    trimmedAudit,
  });
}
