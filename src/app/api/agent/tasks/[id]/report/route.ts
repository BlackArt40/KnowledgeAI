import { NextResponse } from "next/server";
import { getTask, editReport, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { TaskReportRequest } from "@kai/shared/contracts/agent";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// PUT /api/agent/tasks/[id]/report - edit the report body (criterion #3).
// Auto-snapshots the previous content for revision traceability.
export const PUT = withRoute("PUT /api/agent/tasks/[id]/report", handlePUT);
async function handlePUT(req: Request, { params }: Params) {
  const { id } = await params;
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const task = getTask(id);
  if (!task) return apiNotFound("任务不存在");
  // P4-3: owner, or any member of the task's workspace.
  if (!canAccessTask(task, u))
    return apiForbidden("无权访问");
  // Read-only role must not mutate the report: viewer = kb.read + chat.use only.
  if (!can(u.role, "agent.run"))
    return apiForbidden("权限不足：只读角色不能编辑报告");

  const parsed = await parseBody(req, TaskReportRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;

  const updated = editReport(id, parsed.data.report, u.name || u.email);
  return NextResponse.json({ task: updated });
}
