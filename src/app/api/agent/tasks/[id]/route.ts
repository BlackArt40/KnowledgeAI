import { NextResponse } from "next/server";
import { getTask, deleteTask, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { getUserById } from "@/lib/auth/store";
import { can } from "@/lib/team/rbac";
import { recordAudit } from "@/lib/security/audit";
import { apiForbidden, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

async function loadOwned(req: Request, id: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const task = getTask(id);
  if (!task) return { error: apiNotFound("任务不存在") };
  // Owner, or any member of the task's workspace.
  if (!canAccessTask(task, u))
    return { error: apiForbidden("无权访问") };
  return { task, u };
}

export const GET = withRoute("GET /api/agent/tasks/[id]", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadOwned(req, id);
  if ("error" in r) return r.error;
  const userName = (r.task.userId ? getUserById(r.task.userId)?.name : undefined) ?? undefined;
  return NextResponse.json({ task: { ...r.task, userName } });
}

export const DELETE = withRoute("DELETE /api/agent/tasks/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadOwned(req, id);
  if ("error" in r) return r.error;
  // Deleting someone else's research report is destructive: keep it to the task
  // owner (or a manager), not just "any member of the workspace".
  if (r.task.userId !== r.u.id && !can(r.u.role, "member.manage"))
    return apiForbidden("权限不足：仅任务所有者或 Owner/Admin 可删除任务");
  let ok: boolean;
  try {
    ok = await deleteTask(id);
  } catch {
    // DB 删除失败时任务仍在内存，返回 5xx 让客户端重试（幂等）。
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("任务不存在");
  recordAudit({
    actorId: r.u.id,
    actor: r.u.name,
    action: "agent.task_delete",
    target: r.task.topic,
    detail: `删除调研任务（${r.task.status}）`,
  });
  return NextResponse.json({ ok: true });
}
