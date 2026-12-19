import { NextResponse } from "next/server";
import { getTask, saveVersion, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { TaskVersionRequest } from "@kai/shared/contracts/agent";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

async function loadOwned(req: Request, id: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const task = getTask(id);
  if (!task) return { error: apiNotFound("任务不存在") };
  // P4-3: owner, or any member of the task's workspace.
  if (!canAccessTask(task, u))
    return { error: apiForbidden("无权访问") };
  return { task, u };
}

// GET /api/agent/tasks/[id]/versions - list revision history + current report
export const GET = withRoute("GET /api/agent/tasks/[id]/versions", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadOwned(req, id);
  if ("error" in r) return r.error;
  return NextResponse.json({
    versions: r.task.versions ?? [],
    current: r.task.report ?? "",
  });
}

// POST /api/agent/tasks/[id]/versions - save the current report as a named version
export const POST = withRoute("POST /api/agent/tasks/[id]/versions", handlePOST);
async function handlePOST(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadOwned(req, id);
  if ("error" in r) return r.error;
  if (!can(r.u.role, "agent.run"))
    return apiForbidden("权限不足：只读角色不能保存版本");
  const parsed = await parseBody(req, TaskVersionRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const v = saveVersion(id, parsed.data.label, r.u.name || r.u.email);
  return NextResponse.json({ version: v, versions: getTask(id)?.versions ?? [] });
}
