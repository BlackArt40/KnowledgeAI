import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import {
  getWorkspace,
  addWorkspaceMember,
  removeWorkspaceMember,
  setWorkspaceMemberRole,
  getWorkspaceRole,
  workspaceOf,
} from "@/lib/workspace/store";
import {
  getWorkspaceMemberRecord,
  listWorkspaceMemberRecords,
} from "@/lib/workspace/member-store";
import { findMemberByEmail, findMemberByUserId, updateMemberRole } from "@/lib/team/store";
import { findUserByEmail, getUserById } from "@/lib/auth/store";
import { authorize, type RequestUser } from "@/lib/auth/guard";
import { can, outranks } from "@/lib/auth/policy";
import { notifyMember, roleLabel } from "@/lib/team/notify";
import { reserveInviteSeat } from "@/lib/team/invite-seats";
import type { Role } from "@/lib/roles";
import { recordAudit } from "@/lib/security/audit";
import {
  WorkspaceMemberRequest,
  WorkspaceMemberRoleRequest,
} from "@kai/shared/contracts/team";
import { validateJsonBody } from "@kai/shared/contracts/http";
import { badRequest, readJsonBody } from "@/lib/http/body";
import {
  apiBadRequest,
  apiError,
  apiForbidden,
  apiInternalError,
  apiNotFound,
} from "@/lib/http/errors";

export const dynamic = "force-dynamic";

/** Resolve the workspace named in the request (defaults to the active one) and
 *  require the caller to be a WorkspaceMember of it (or its owner). */
function loadWorkspace(u: RequestUser, workspaceId?: string) {
  // u 已由 handler 的 authorize() 解析；这里只按目标 workspaceId 校验成员身份与目标租户角色。
  const ws = getWorkspace(workspaceId || u.workspaceId);
  if (!ws) return { error: apiNotFound("工作区不存在") };
  if (ws.ownerId !== u.id && !workspaceOf(ws.id, u.id)) {
    return { error: apiForbidden("无权访问该工作区") };
  }
  // Caller's role IN the target workspace (may differ from cookie workspace).
  const actorRole: Role = ws.ownerId === u.id ? "owner" : (getWorkspaceRole(ws.id, u.id) ?? u.role);
  return { u, ws, actorRole };
}

function rawWorkspaceId(raw: unknown): string | undefined {
  return typeof raw === "object" && raw !== null && "workspaceId" in raw
    ? ((raw as { workspaceId?: unknown }).workspaceId as string | undefined)
    : undefined;
}

async function handleGET(req: Request) {
  const auth = await authorize(req);
  if (auth.error) return auth.error;
  const { user: u } = auth;
  const url = new URL(req.url);
  const r = loadWorkspace(u, url.searchParams.get("workspaceId") ?? undefined);
  if ("error" in r) return r.error;
  const { ws } = r;
  const members = listWorkspaceMemberRecords(ws.id).map((rec) => {
    const account = getUserById(rec.userId);
    const roster = findMemberByUserId(rec.userId);
    const email = account?.email ?? roster?.email ?? "";
    const status =
      account?.status === "banned" || roster?.status === "suspended" ? "suspended" : "active";
    return {
      email,
      name: account?.name ?? roster?.name ?? email.split("@")[0] ?? email,
      role: getWorkspaceRole(ws.id, rec.userId) ?? rec.role,
      status: roster?.status === "invited" ? "invited" : status,
    };
  });
  return NextResponse.json({
    workspace: { id: ws.id, name: ws.name, plan: ws.plan },
    members,
    canManage: ws.ownerId === u.id,
  });
}

/** POST /api/workspaces/members { workspaceId?, email, role? } - owner adds a member. */
async function handlePOST(req: Request) {
  const auth = await authorize(req);
  if (auth.error) return auth.error;
  const { user: u } = auth;
  // 鉴权先于字段校验：越权调用者应先拿到 403，而不是被 email 格式的 400 挡在
  // 前面（authz 矩阵测试固定了这个顺序）。因此这里先取 body 里的 workspaceId
  // 定位租户，通过所有权闸门后再跑完整契约校验。
  const read = await readJsonBody(req);
  const { raw } = read;
  const workspaceId = rawWorkspaceId(raw) ?? new URL(req.url).searchParams.get("workspaceId") ?? undefined;
  const r = loadWorkspace(u, typeof workspaceId === "string" ? workspaceId : undefined);
  if ("error" in r) return r.error;
  const { ws } = r;
  if (ws.ownerId !== u.id) {
    return apiForbidden("权限不足：仅工作区所有者可管理成员");
  }
  if (!read.ok) return badRequest("无效的请求体");
  const parsed = validateJsonBody(WorkspaceMemberRequest, raw);
  if (!parsed.ok) return badRequest(parsed.error, parsed.issues);
  const { email, role } = parsed.data;
  if (role === "owner") {
    return apiForbidden("不能通过此接口添加 Owner 角色");
  }
  // Workspace membership is keyed by account userId; require a registered
  // account that is also an active team member.
  const account = findUserByEmail(email);
  if (!account) {
    return apiBadRequest("该成员尚未注册账号，无法加入工作区");
  }
  const member = findMemberByUserId(account.id) ?? findMemberByEmail(email);
  if (!member || member.status !== "active") {
    return apiBadRequest("该邮箱不是已加入团队的成员");
  }
  if (getWorkspaceMemberRecord(ws.id, account.id)) {
    return apiError(409, "conflict", "该成员已在工作区中");
  }
  try {
    await addWorkspaceMember(ws.id, account.id, role ?? "viewer");
  } catch {
    return apiInternalError("添加成员失败，请稍后重试");
  }
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "workspace.member_add",
    target: ws.name,
    detail: `添加工作区成员 ${email}`,
  });
  return NextResponse.json({ ok: true }, { status: 201 });
}

/** PATCH /api/workspaces/members { workspaceId?, email, role } - workspace admin updates role. */
async function handlePATCH(req: Request) {
  const auth = await authorize(req);
  if (auth.error) return auth.error;
  const { user: u } = auth;
  const read = await readJsonBody(req);
  const { raw } = read;
  const workspaceId = rawWorkspaceId(raw) ?? new URL(req.url).searchParams.get("workspaceId") ?? undefined;
  const r = loadWorkspace(u, typeof workspaceId === "string" ? workspaceId : undefined);
  if ("error" in r) return r.error;
  const { ws, actorRole } = r;
  if (!can(actorRole, "member.manage")) {
    return apiForbidden("权限不足：仅 Owner/Admin 可管理成员");
  }
  if (!read.ok) return badRequest("无效的请求体");
  const parsed = validateJsonBody(WorkspaceMemberRoleRequest, raw);
  if (!parsed.ok) return badRequest(parsed.error, parsed.issues);
  const { role } = parsed.data;
  const email = parsed.data.email.trim().toLowerCase();
  const account = findUserByEmail(email);
  const record = account ? getWorkspaceMemberRecord(ws.id, account.id) : undefined;
  const pendingMember = findMemberByEmail(email);
  const isPendingInvite = !record && !!pendingMember && pendingMember.status === "invited";

  if (!record && !isPendingInvite) return apiNotFound("成员不存在");
  const targetRole: Role = record
    ? (account!.id === ws.ownerId ? "owner" : record.role)
    : pendingMember!.role;
  if (role === "owner") return apiForbidden("不能通过此接口设置 Owner 角色");
  if (targetRole === "owner") return apiForbidden("不能修改 Owner 的角色");
  if (email === u.email.toLowerCase()) return apiForbidden("不能修改自己的角色");
  if (!outranks(actorRole, targetRole)) {
    return apiForbidden("权限不足：不能管理同级或更高权限的成员");
  }
  if (!outranks(actorRole, role)) {
    return apiForbidden("权限不足：不能授予与自己相同或更高的角色");
  }

  try {
    if (record && account) {
      await setWorkspaceMemberRole(ws.id, account.id, role);
    } else if (pendingMember) {
      // Pending invitation: update invited roster role only (never global User.role).
      await updateMemberRole(pendingMember.id, role, u.name);
      reserveInviteSeat(ws.id, email, role);
    }
  } catch {
    return apiInternalError("角色更新失败，请稍后重试");
  }
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "workspace.member_role",
    target: ws.name,
    detail: `成员 ${email} 角色由 ${targetRole} 调整为 ${role}`,
  });
  notifyMember(
    email,
    {
      title: "团队角色已更新",
      body: `${u.name} 将你的角色调整为 ${roleLabel(role)}`,
      link: "/team",
    },
    { exceptUserId: u.id }
  );
  return NextResponse.json({ ok: true, role });
}

/** DELETE /api/workspaces/members?workspaceId=&email= - owner/admin removes non-owner member. */
async function handleDELETE(req: Request) {
  const auth = await authorize(req);
  if (auth.error) return auth.error;
  const { user: u } = auth;
  const url = new URL(req.url);
  const r = loadWorkspace(u, url.searchParams.get("workspaceId") ?? undefined);
  if ("error" in r) return r.error;
  const { ws, actorRole } = r;
  if (ws.ownerId !== u.id && !can(actorRole, "member.manage")) {
    return apiForbidden("权限不足：仅工作区所有者或管理员可管理成员");
  }
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  if (email === u.email.toLowerCase()) {
    return apiBadRequest("不能移除工作区所有者");
  }
  const account = findUserByEmail(email);
  if (!account || account.id === ws.ownerId) {
    return apiBadRequest("不能移除工作区所有者");
  }
  if (!getWorkspaceMemberRecord(ws.id, account.id)) {
    return apiNotFound("该成员不在工作区中");
  }
  const targetRole: Role = getWorkspaceRole(ws.id, account.id) ?? "viewer";
  if (!outranks(actorRole, targetRole)) {
    return apiForbidden("权限不足：不能移除同级或更高权限的成员");
  }
  try {
    await removeWorkspaceMember(ws.id, account.id);
  } catch {
    return apiInternalError("删除失败，请稍后重试");
  }
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "workspace.member_remove",
    target: ws.name,
    detail: `移除工作区成员 ${email}`,
  });
  return NextResponse.json({ ok: true });
}

export const GET = withRoute("GET /api/workspaces/members", handleGET);
export const POST = withRoute("POST /api/workspaces/members", handlePOST);
export const PATCH = withRoute("PATCH /api/workspaces/members", handlePATCH);
export const DELETE = withRoute("DELETE /api/workspaces/members", handleDELETE);
