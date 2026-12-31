import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { getUserById, updateUser, deleteUser, sanitize, type User } from "@/lib/auth/store";
import { getRequestUser } from "@/lib/auth/guard";
import { verifyToken, verifyTokenClaims, createToken, revokeJti } from "@/lib/auth/session";
import { listKbs } from "@/lib/kb/store";
import { deleteKb } from "@/lib/kb/lifecycle";
import { deleteAllConversations } from "@/lib/chat/store";
import { deleteAllTasks } from "@/lib/agent/store";
import { deleteSecurityData, addSession, getSecurity, revokeSession } from "@/lib/security/store";
import { clientInfoFromRequest } from "@/lib/security/ua";
import { recordAudit } from "@/lib/security/audit";
import { deleteUsageData } from "@/lib/usage/store";
import {
  effectiveWorkspacePlan,
  getWorkspace,
  getWorkspaceRole,
  resolveWorkspace,
  deleteWorkspacesOwnedBy,
  removeMemberEverywhere,
} from "@/lib/workspace/store";
import { readRequestCookie } from "@/lib/http/cookies";
import {
  apiBadRequest,
  apiError,
  apiForbidden,
  apiInternalError,
  apiNotFound,
  apiServiceUnavailable,
  apiUnauthorized,
} from "@/lib/http/errors";
import { UserVersionConflictError } from "@/lib/db/persist";
import { log } from "@/lib/observability/log";
import { UpdateProfileRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

/** Extract the JWT from cookie (kai-token) or Authorization: Bearer header. */
function extractToken(req: Request): string | null {
  const cookieToken = readRequestCookie(req, "kai-token");
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  return cookieToken || bearerToken;
}

/** Resolve the authenticated user id from a request, or null. */
async function authId(req: Request): Promise<string | null> {
  const token = extractToken(req);
  if (!token) return null;
  const payload = await verifyToken(token);
  return payload?.id ?? null;
}

// GET /api/auth/me - get current user from cookie or Authorization header
async function handleGET(req: Request) {
  // Single API surface: SDKs identify themselves with an API key,
  // so this read path (and only this one) opts into API-key auth. The response
  // gains workspaceId/workspaceName — the fields the former /api/v1/me exposed.
  const bearerToken = req.headers.get("authorization")?.startsWith("Bearer ")
    ? req.headers.get("authorization")!.slice(7)
    : "";
  if (bearerToken.startsWith("kai_sk_")) {
    const u = await getRequestUser(req, { allowApiKey: true });
    const owner = u ? getUserById(u.id) : null;
    if (!u || !owner) return NextResponse.json({ user: null }, { status: 401 });
    return NextResponse.json({
      user: {
        ...withEffectivePlan(req, owner),
        role: getWorkspaceRole(u.workspaceId, owner.id) ?? owner.role,
        platformRole: owner.role,
        workspaceId: u.workspaceId,
        workspaceName: getWorkspace(u.workspaceId)?.name,
      },
    });
  }

  const id = await authId(req);
  // Keep the response body stable for JSON-only clients while returning the
  // semantically correct status for a missing or expired session.
  if (!id) return NextResponse.json({ user: null }, { status: 401 });

  const user = getUserById(id);
  if (!user) return NextResponse.json({ user: null }, { status: 401 });

  return NextResponse.json({ user: withEffectivePlan(req, user) });
}

/**
 * `plan` in API responses is the **effective** plan of the caller's current
 * Workspace: multi-tenant upgrades are written to the workspace (
 * `setWorkspacePlan`). the per-user `users.plan` column is gone, so
 * the workspace is the only source (a user-level column reported every member
 * except the payer as "free").
 */
function withEffectivePlan(req: Request, user: User) {
  const ws = resolveWorkspace(user.id, readRequestCookie(req, "kai-workspace"));
  const workspaceRole = ws ? getWorkspaceRole(ws.id, user.id) ?? user.role : user.role;
  return {
    ...sanitize(user),
    role: workspaceRole,
    platformRole: user.role,
    plan: effectiveWorkspacePlan(req, user),
  };
}

// PATCH /api/auth/me - update profile (name) and/or password
// Body: { name?, currentPassword?, newPassword? }
async function handlePATCH(req: Request) {
  const id = await authId(req);
  if (!id) {
    return apiUnauthorized();
  }

  const parsed = await parseBody(req, UpdateProfileRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Nothing to update
  if (body.name === undefined && !body.newPassword && body.locale === undefined) {
    return apiBadRequest("没有需要更新的字段");
  }

  let result: Awaited<ReturnType<typeof updateUser>>;
  try {
    result = await updateUser(id, {
      name: body.name,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
      locale: body.locale,
    });
  } catch (err) {
    if (err instanceof UserVersionConflictError) {
      return apiError(409, "conflict", "账号信息已被并发修改，请刷新后重试");
    }
    log.error({ err, userId: id }, "[auth/me] updateUser DB write failed");
    return apiServiceUnavailable("资料保存暂时不可用，请稍后重试");
  }

  if ("error" in result) {
    return apiError(400, "invalid_body", result.error);
  }

  // Re-issue JWT so the token carries the updated name (and, after a
  // password change, bind it to a fresh session while revoking all old ones).
  let token: string;
  if (body.newPassword) {
    const rawToken = extractToken(req);
    const oldClaims = rawToken ? await verifyTokenClaims(rawToken) : null;
    // Revoke every existing session (including the caller's old token) so a
    // stolen 7-day JWT stops working immediately after a password change.
    try {
      for (const s of getSecurity(id).sessions) await revokeSession(id, s.id);
      if (oldClaims?.jti) revokeJti(oldClaims.jti);
      const info = clientInfoFromRequest(req);
      const sessions = await addSession(id, info);
      token = await createToken({
        id: result.id,
        email: result.email,
        name: result.name,
        role: result.role,
      }, 7 * 86400, { jti: sessions[0]?.id });
    } catch (err) {
      if (err instanceof UserVersionConflictError) {
        return apiError(409, "conflict", "会话更新发生并发冲突，请重试");
      }
      log.error({ err, userId: id }, "[auth/me] password-change session rotation DB write failed");
      return apiServiceUnavailable("会话更新暂时不可用，请稍后重试");
    }
  } else {
    token = await createToken({
      id: result.id,
      email: result.email,
      name: result.name,
      role: result.role,
    });
  }

  // 与 GET 同口径：plan 返回工作区生效套餐，避免 PATCH 前后用户看到的套餐跳变
  const res = NextResponse.json({ user: withEffectivePlan(req, result), token });
  res.cookies.set("kai-token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 7 * 86400,
    path: "/",
  });
  return res;
}


// DELETE /api/auth/me - permanently delete the current user's account and all
// associated data (KBs, conversations, agent tasks, security, billing).
async function handleDELETE(req: Request) {
  const id = await authId(req);
  if (!id) {
    return apiUnauthorized();
  }

  const user = getUserById(id);
  if (!user) {
    return apiNotFound("用户不存在");
  }

  // Prevent the only owner from deleting their account (team would be
  // left ownerless). In a real app this would check for other owners.
  if (user.role === "owner") {
    return apiForbidden("Owner 账户不可删除，请先转移所有权");
  }

  // GDPR：删除动作本身进审计链（在数据删除前写入，actor 信息才完整）。
  // 没有这条记录，哈希链里「账号凭空消失」且无任何痕迹。
  recordAudit({
    actorId: user.id,
    actor: user.name,
    action: "account.delete",
    target: user.email,
    detail: "用户自助删除账号",
  });

  // Delete all user data across stores. 每一步都先落库、失败抛错；
  // 整个链在一个 try 里，任何一步失败返回 5xx（重试幂等），用户行尚未删除。
  try {
    for (const kb of listKbs(id)) await deleteKb(kb.id);
    await deleteAllConversations(id);
    await deleteAllTasks(id);
    await deleteSecurityData(id);
    await deleteUsageData(id);
    await removeMemberEverywhere(user.id);
    await deleteWorkspacesOwnedBy(id);
    await deleteUser(id);
  } catch (err) {
    log.error({ err, userId: id }, "[auth/me] account delete failed");
    return apiInternalError("删除失败，请稍后重试");
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set("kai-token", "", { httpOnly: true, maxAge: 0, path: "/" });
  return res;
}

// Request tracing + SLI metrics.
export const GET = withRoute("api /api/auth/me GET", handleGET);
export const PATCH = withRoute("api /api/auth/me PATCH", handlePATCH);
export const DELETE = withRoute("api /api/auth/me DELETE", handleDELETE);
