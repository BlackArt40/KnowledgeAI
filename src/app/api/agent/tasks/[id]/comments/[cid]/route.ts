import { NextResponse } from "next/server";
import { getTask, deleteComment, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { recordAudit } from "@/lib/security/audit";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; cid: string }> };

// DELETE /api/agent/tasks/[id]/comments/[cid] - remove a comment (owner only)
export const DELETE = withRoute("DELETE /api/agent/tasks/[id]/comments/[cid]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const { id, cid } = await params;
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const task = getTask(id);
  if (!task) return apiNotFound("任务不存在");
  // P4-3: owner, or any member of the task's workspace.
  if (!canAccessTask(task, u))
    return apiForbidden("无权访问");
  const comment = (task.comments ?? []).find((c) => c.id === cid);
  if (!comment) return apiNotFound("评论不存在");
  // Deleting a comment used to be "any member": only its author, the task owner,
  // or a manager may remove it.
  const isAuthor = comment.userId === u.id;
  const isTaskOwner = task.userId === u.id;
  if (!isAuthor && !isTaskOwner && !can(u.role, "member.manage"))
    return apiForbidden("权限不足：仅评论作者、任务所有者或 Owner/Admin 可删除评论");
  const ok = deleteComment(id, cid);
  if (!ok) return apiNotFound("评论不存在");
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "agent.comment_delete",
    target: task.topic,
    detail: `删除 ${comment.userName} 的评论：${comment.text.slice(0, 60)}`,
  });
  return NextResponse.json({ ok: true });
}
