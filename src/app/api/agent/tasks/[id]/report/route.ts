import { NextResponse } from "next/server";
import { getTask, editReport, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { TaskReportRequest } from "@kai/shared/contracts/agent";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// PUT /api/agent/tasks/[id]/report - edit the report body (criterion #3).
// Auto-snapshots the previous content for revision traceability.
export async function PUT(req: Request, { params }: Params) {
  const { id } = await params;
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const task = getTask(id);
  if (!task) return NextResponse.json({ error: "任务不存在" }, { status: 404 });
  // P4-3: owner, or any member of the task's workspace.
  if (!canAccessTask(task, u))
    return NextResponse.json({ error: "无权访问" }, { status: 403 });
  // Read-only role must not mutate the report: viewer = kb.read + chat.use only.
  if (!can(u.role, "agent.run"))
    return NextResponse.json({ error: "权限不足：只读角色不能编辑报告" }, { status: 403 });

  const parsed = await parseBody(req, TaskReportRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;

  const updated = editReport(id, parsed.data.report, u.name || u.email);
  return NextResponse.json({ task: updated });
}
