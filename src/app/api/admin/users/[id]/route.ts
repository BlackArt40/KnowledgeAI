import { NextResponse } from "next/server";
import { deleteUserDeep, setUserStatus } from "@/lib/admin/store";
import { getUserById } from "@/lib/auth/store";
import { authorize } from "@/lib/auth/guard";
import { outranks } from "@/lib/auth/policy";
import { recordAudit } from "@/lib/security/audit";
import { UserStatusRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { log } from "@/lib/observability/log";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiError, apiForbidden, apiInternalError, apiNotFound, apiServiceUnavailable } from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
export const PATCH = withRoute("PATCH /api/admin/users/[id]", handlePATCH);
async function handlePATCH(req: Request, { params }: Params) {
  const guard = await authorize(req, { platform: true, minRole: "admin" });
  if (guard.error) return guard.error;
  const { id } = await params;
  const parsed = await parseBody(req, UserStatusRequest);
  if (!parsed.ok) return parsed.response;
  const { status } = parsed.data;
  const target = getUserById(id);
  if (!target) return apiNotFound("用户不存在");
  if (target.id === guard.user.id) {
    return apiBadRequest("不能修改自己的账号状态");
  }
  // 角色层级：管理员只能操作严格低于自己角色的账号（不能压制同级或 Owner）。
  if (!outranks(guard.user.platformRole, target.role)) {
    return apiForbidden("无权修改同级或更高角色用户的状态");
  }
  let user: Awaited<ReturnType<typeof setUserStatus>>;
  try {
    user = await setUserStatus(target.id, status);
  } catch (err) {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "用户状态已被并发修改，请刷新后重试");
    }
    log.error({ err, userId: target.id }, "[admin/users] setUserStatus DB write failed");
    return apiServiceUnavailable("更新用户状态暂时不可用，请稍后重试");
  }
  if (!user) return apiNotFound("用户不存在");
  recordAudit({
    actorId: guard.user.id,
    actor: guard.user.name,
    action: status === "banned" ? "admin.user_ban" : "admin.user_unban",
    target: `${user.name} (${user.email})`,
    detail: status === "banned" ? "封禁用户" : "解封用户",
  });
  return NextResponse.json({ user });
}

/**
 * DELETE /api/admin/users/[id] - 彻底删除账号（**仅 Owner**）。
 *
 * 之前只能进数据库删，导致 e2e/演示账号清理没有正规入口。守卫：
 * 仅 Owner 可调用（删号不可逆，权限级别高于可逆的封禁）、
 * 不能删自己（避免误操作把当前会话变成幽灵）、不能删 Owner（团队会失去所有者），
 * 且操作写入审计。数据清理口径与自助删号一致（见 admin/store.deleteUserDeep）。
 */
export const DELETE = withRoute("DELETE /api/admin/users/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const guard = await authorize(req, { platform: true, minRole: "owner" });
  if (guard.error) return guard.error;
  const { id } = await params;

  if (id === guard.user.id) {
    return apiBadRequest("不能删除自己的账号");
  }
  const target = getUserById(id);
  if (!target) return apiNotFound("用户不存在");
  if (target.role === "owner") {
    return apiForbidden("Owner 账户不可删除，请先转移所有权");
  }

  let ok: boolean;
  try {
    ok = await deleteUserDeep(target.id);
  } catch (err) {
    // KB 库删除失败会中断 deleteUserDeep（用户行保留），返回 5xx 可重试。
    log.error({ err, userId: target.id }, "[admin] deleteUserDeep failed");
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("用户不存在");

  recordAudit({
    actorId: guard.user.id,
    actor: guard.user.name,
    action: "admin.user_delete",
    target: `${target.name} (${target.email})`,
    detail: "删除用户及其数据",
  });
  return NextResponse.json({ ok: true, id: target.id });
}
