import { NextResponse } from "next/server";
import { getMember, updateMemberRole, removeMember } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can, outranks } from "@/lib/team/rbac";
import { notifyMember, roleLabel } from "@/lib/team/notify";
import { MemberRoleRequest } from "@kai/shared/contracts/team";
import { parseBody } from "@/lib/http/body";
import { apiForbidden, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// PATCH /api/team/members/[id]  { role }  (owner/admin only)
export const PATCH = withRoute("PATCH /api/team/members/[id]", handlePATCH);
async function handlePATCH(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  if (!can(u.role, "member.manage")) {
    return apiForbidden("权限不足：仅 Owner/Admin 可管理成员");
  }

  const { id } = await params;
  const parsed = await parseBody(req, MemberRoleRequest);
  if (!parsed.ok) return parsed.response;
  const { role } = parsed.data;

  const target = getMember(id);
  if (!target) return apiNotFound("成员不存在");

  // Guard: cannot promote anyone to owner through this endpoint.
  if (role === "owner") {
    return apiForbidden("不能通过此接口设置 Owner 角色");
  }
  // Guard: an owner's role is locked (only seeded/transferable elsewhere).
  if (target.role === "owner") {
    return apiForbidden("不能修改 Owner 的角色");
  }
  // Guard: don't let a user change their own role.
  if (target.email.toLowerCase() === u.email.toLowerCase()) {
    return apiForbidden("不能修改自己的角色");
  }
  // Relative authority: peers and superiors are out of reach. Without this an
  // admin could demote every other admin (and then remove them).
  if (!outranks(u.role, target.role)) {
    return apiForbidden("权限不足：不能管理同级或更高权限的成员");
  }
  // A manager cannot mint peers: admin may only assign editor/viewer.
  if (!outranks(u.role, role)) {
    return apiForbidden("权限不足：不能授予与自己相同或更高的角色");
  }

  const member = await updateMemberRole(id, role, u.name);
  if (!member) return apiNotFound("成员不存在");
  notifyMember(
    member.email,
    {
      title: "团队角色已更新",
      body: `${u.name} 将你的角色调整为 ${roleLabel(member.role)}`,
      link: "/team",
    },
    { exceptUserId: u.id }
  );
  return NextResponse.json({ member });
}

// DELETE /api/team/members/[id]  (owner/admin only)
export const DELETE = withRoute("DELETE /api/team/members/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  if (!can(u.role, "member.manage")) {
    return apiForbidden("权限不足：仅 Owner/Admin 可移除成员");
  }

  const { id } = await params;
  const target = getMember(id);
  if (!target) return apiNotFound("成员不存在");

  // Guard: owners cannot be removed (prevents leaving the team ownerless).
  if (target.role === "owner") {
    return apiForbidden("不能移除 Owner");
  }
  // Guard: don't let a user remove themselves.
  if (target.email.toLowerCase() === u.email.toLowerCase()) {
    return apiForbidden("不能移除自己");
  }
  // Same hierarchy rule as role changes: no removing peers/superiors.
  if (!outranks(u.role, target.role)) {
    return apiForbidden("权限不足：不能移除同级或更高权限的成员");
  }

  let ok: boolean;
  try {
    ok = await removeMember(id, u.name);
  } catch {
    // P1-2：DB 删除失败时成员仍在内存，返回 5xx 让客户端重试（幂等）。
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("成员不存在");
  notifyMember(target.email, {
    title: "你已被移出团队",
    body: `${u.name} 已将你从团队中移除`,
    link: "/team",
  });
  return NextResponse.json({ ok: true });
}
