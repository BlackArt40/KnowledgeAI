import { NextResponse } from "next/server";
import { getMember, updateMemberRole, removeMember, isMemberInWorkspace } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { can, outranks } from "@/lib/team/rbac";
import { notifyMember, roleLabel } from "@/lib/team/notify";
import { MemberRoleRequest } from "@kai/shared/contracts/team";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// PATCH /api/team/members/[id]  { role }  (owner/admin only)
export async function PATCH(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!can(u.role, "member.manage")) {
    return NextResponse.json({ error: "权限不足：仅 Owner/Admin 可管理成员" }, { status: 403 });
  }

  const { id } = await params;
  const parsed = await parseBody(req, MemberRoleRequest);
  if (!parsed.ok) return parsed.response;
  const { role } = parsed.data;

  const target = getMember(id);
  // 第 0 批止血：成员行按邮箱全局唯一、没有 workspaceId，缺了租户校验时
  // 任何 owner/admin 都能改到别的租户的成员。跨租户一律按"不存在"处理，
  // 不泄露目标是否存在。
  if (!target || !isMemberInWorkspace(id, u.workspaceId)) {
    return NextResponse.json({ error: "成员不存在" }, { status: 404 });
  }

  // Guard: cannot promote anyone to owner through this endpoint.
  if (role === "owner") {
    return NextResponse.json({ error: "不能通过此接口设置 Owner 角色" }, { status: 403 });
  }
  // Guard: an owner's role is locked (only seeded/transferable elsewhere).
  if (target.role === "owner") {
    return NextResponse.json({ error: "不能修改 Owner 的角色" }, { status: 403 });
  }
  // Guard: don't let a user change their own role.
  if (target.email.toLowerCase() === u.email.toLowerCase()) {
    return NextResponse.json({ error: "不能修改自己的角色" }, { status: 403 });
  }
  // Relative authority: peers and superiors are out of reach. Without this an
  // admin could demote every other admin (and then remove them).
  if (!outranks(u.role, target.role)) {
    return NextResponse.json({ error: "权限不足：不能管理同级或更高权限的成员" }, { status: 403 });
  }
  // A manager cannot mint peers: admin may only assign editor/viewer.
  if (!outranks(u.role, role)) {
    return NextResponse.json({ error: "权限不足：不能授予与自己相同或更高的角色" }, { status: 403 });
  }

  const member = await updateMemberRole(id, role, u.name, u.id);
  if (!member) return NextResponse.json({ error: "成员不存在" }, { status: 404 });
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
export async function DELETE(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!can(u.role, "member.manage")) {
    return NextResponse.json({ error: "权限不足：仅 Owner/Admin 可移除成员" }, { status: 403 });
  }

  const { id } = await params;
  const target = getMember(id);
  // 同上：跨租户的目标按"不存在"处理（否则会把对方账号降级成 viewer 或直接移出团队）。
  if (!target || !isMemberInWorkspace(id, u.workspaceId)) {
    return NextResponse.json({ error: "成员不存在" }, { status: 404 });
  }

  // Guard: owners cannot be removed (prevents leaving the team ownerless).
  if (target.role === "owner") {
    return NextResponse.json({ error: "不能移除 Owner" }, { status: 403 });
  }
  // Guard: don't let a user remove themselves.
  if (target.email.toLowerCase() === u.email.toLowerCase()) {
    return NextResponse.json({ error: "不能移除自己" }, { status: 403 });
  }
  // Same hierarchy rule as role changes: no removing peers/superiors.
  if (!outranks(u.role, target.role)) {
    return NextResponse.json({ error: "权限不足：不能移除同级或更高权限的成员" }, { status: 403 });
  }

  const ok = removeMember(id, u.name, u.id);
  if (!ok) return NextResponse.json({ error: "成员不存在" }, { status: 404 });
  notifyMember(target.email, {
    title: "你已被移出团队",
    body: `${u.name} 已将你从团队中移除`,
    link: "/team",
  });
  return NextResponse.json({ ok: true });
}
