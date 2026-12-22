import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import {
  getWorkspace,
  addWorkspaceMember,
  removeWorkspaceMember,
} from "@/lib/workspace/store";
import { findMemberByEmail, findMemberByUserId } from "@/lib/team/store";
import { findUserByEmail, getUserById } from "@/lib/auth/store";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { WorkspaceMemberRequest } from "@kai/shared/contracts/team";
import { validateJsonBody } from "@kai/shared/contracts/http";
import { badRequest, readJsonBody } from "@/lib/http/body";
import { apiBadRequest, apiError, apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

/** Resolve the workspace named in the request (defaults to the active one) and
 *  require the caller to be a member of it. */
async function loadWorkspace(req: Request, workspaceId?: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const ws = getWorkspace(workspaceId || u.workspaceId);
  if (!ws) return { error: apiNotFound("工作区不存在") };
  if (!ws.memberIds.includes(u.id) && ws.ownerId !== u.id) {
    return { error: apiForbidden("无权访问该工作区") };
  }
  return { u, ws };
}

async function handleGET(req: Request) {
  const url = new URL(req.url);
  const r = await loadWorkspace(req, url.searchParams.get("workspaceId") ?? undefined);
  if ("error" in r) return r.error;
  const { u, ws } = r;
  const members = ws.memberIds.flatMap((userId) => {
    const account = getUserById(userId);
    if (!account) return [];
    const member = findMemberByUserId(userId) ?? findMemberByEmail(account.email);
    return [{
      email: account.email,
      name: account.name ?? member?.name ?? account.email,
      role: member?.role ?? null,
      status: member?.status ?? null,
    }];
  });
  return NextResponse.json({
    workspace: { id: ws.id, name: ws.name, plan: ws.plan },
    members,
    canManage: ws.ownerId === u.id,
  });
}

/** POST /api/workspaces/members { workspaceId?, email } - owner adds a member. */
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  // 鉴权先于字段校验：越权调用者应先拿到 403，而不是被 email 格式的 400 挡在
  // 前面（authz 矩阵测试固定了这个顺序）。因此这里先取 body 里的 workspaceId
  // 定位租户，通过所有权闸门后再跑完整契约校验。
  const read = await readJsonBody(req);
  const { raw } = read;
  const workspaceId = typeof raw === "object" && raw !== null && "workspaceId" in raw
    ? (raw as { workspaceId?: unknown }).workspaceId
    : undefined;
  const r = await loadWorkspace(req, typeof workspaceId === "string" ? workspaceId : undefined);
  if ("error" in r) return r.error;
  const { ws } = r;
  if (ws.ownerId !== u.id) {
    return apiForbidden("权限不足：仅工作区所有者可管理成员");
  }
  if (!read.ok) return badRequest("无效的请求体");
  const parsed = validateJsonBody(WorkspaceMemberRequest, raw);
  if (!parsed.ok) return badRequest(parsed.error, parsed.issues);
  const email = parsed.data.email;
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
  if (ws.memberIds.includes(account.id)) {
    return apiError(409, "conflict", "该成员已在工作区中");
  }
  await addWorkspaceMember(ws.id, account.id);
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "workspace.member_add",
    target: ws.name,
    detail: `添加工作区成员 ${email}`,
  });
  return NextResponse.json({ ok: true }, { status: 201 });
}

/** DELETE /api/workspaces/members?workspaceId=&email= - owner removes. */
async function handleDELETE(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const url = new URL(req.url);
  const r = await loadWorkspace(req, url.searchParams.get("workspaceId") ?? undefined);
  if ("error" in r) return r.error;
  const { ws } = r;
  if (ws.ownerId !== u.id) {
    return apiForbidden("权限不足：仅工作区所有者可管理成员");
  }
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  if (email === u.email.toLowerCase()) {
    return apiBadRequest("不能移除工作区所有者");
  }
  const account = findUserByEmail(email);
  if (!account || account.id === ws.ownerId) {
    return apiBadRequest("不能移除工作区所有者");
  }
  if (!ws.memberIds.includes(account.id)) {
    return apiNotFound("该成员不在工作区中");
  }
  await removeWorkspaceMember(ws.id, account.id);
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "workspace.member_remove",
    target: ws.name,
    detail: `移除工作区成员 ${email}`,
  });
  return NextResponse.json({ ok: true });
}

export const GET = withRoute("api /api/workspaces/members GET", handleGET);
export const POST = withRoute("api /api/workspaces/members POST", handlePOST);
export const DELETE = withRoute("api /api/workspaces/members DELETE", handleDELETE);
