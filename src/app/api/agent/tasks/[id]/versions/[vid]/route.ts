import { NextResponse } from "next/server";
import { getTask, getVersion, restoreVersion, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; vid: string }> };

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

// GET /api/agent/tasks/[id]/versions/[vid] - fetch a specific version snapshot
export const GET = withRoute("GET /api/agent/tasks/[id]/versions/[vid]", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id, vid } = await params;
  const r = await loadOwned(req, id);
  if ("error" in r) return r.error;
  const v = getVersion(id, vid);
  if (!v) return apiNotFound("版本不存在");
  return NextResponse.json({ version: v });
}

// POST /api/agent/tasks/[id]/versions/[vid] - restore the report to this version
export const POST = withRoute("POST /api/agent/tasks/[id]/versions/[vid]", handlePOST);
async function handlePOST(req: Request, { params }: Params) {
  const { id, vid } = await params;
  const r = await loadOwned(req, id);
  if ("error" in r) return r.error;
  if (!can(r.u.role, "agent.run"))
    return apiForbidden("权限不足：只读角色不能恢复版本");
  const ok = restoreVersion(id, vid, r.u.name || r.u.email);
  if (!ok) return apiNotFound("版本不存在");
  return NextResponse.json({ task: getTask(id) });
}
