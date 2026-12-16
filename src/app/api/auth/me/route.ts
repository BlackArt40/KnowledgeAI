import { NextResponse } from "next/server";
import { getUserById, updateUser, deleteUser, sanitize, type User } from "@/lib/auth/store";
import { getRequestUser } from "@/lib/auth/guard";
import { verifyTokenClaims, createToken, revokeJti } from "@/lib/auth/session";
import { listKbs, deleteKb } from "@/lib/kb/store";
import { deleteAllConversations } from "@/lib/chat/store";
import { deleteAllTasks } from "@/lib/agent/store";
import { deleteSecurityData } from "@/lib/security/store";
import { recordAudit } from "@/lib/security/audit";
import { deleteBillingData } from "@/lib/billing/store";
import { effectiveWorkspacePlan, getWorkspace } from "@/lib/workspace/store";
import { withApiTrace } from "@/lib/obs/trace";
import { UpdateProfileRequest } from "@kai/shared/contracts/auth";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

/** Extract the JWT from cookie (kai-token) or Authorization: Bearer header. */
function extractToken(req: Request): string | null {
  const cookieToken = req.headers
    .get("cookie")
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith("kai-token="))
    ?.split("=")[1];
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  return cookieToken || bearerToken;
}

/**
 * Resolve the authenticated account (plus the session `jti`) from a request,
 * or null.
 *
 * 第 0 批止血：token 只证明"曾经登录"——签名和有效期都不反映账号当前状态。
 * 此前这一层只解出 id，被封禁的账号仍能用旧 token 读/改资料并换到一张新的
 * 7 天 token；同时重签出来的 token 换了新 jti，旧 token 既没人拉黑、注销也只
 * 拉黑新 jti，等于留下一条不可撤销的影子会话。这里统一改为：令牌校验之后
 * 必须再取一次实时账号并确认 `status === "active"`，并把 jti 一并带出，供
 * 重签时吊销上一枚 token。
 */
async function authSession(req: Request): Promise<{ user: User; jti?: string } | null> {
  const token = extractToken(req);
  if (!token) return null;
  const claims = await verifyTokenClaims(token);
  if (!claims) return null;
  const user = getUserById(claims.id);
  if (!user || user.status !== "active") return null;
  return { user, jti: claims.jti };
}

// GET /api/auth/me - get current user from cookie or Authorization header
async function handleGET(req: Request) {
  // Single API surface (2026-11-27): SDKs identify themselves with an API key,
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
        workspaceId: u.workspaceId,
        workspaceName: getWorkspace(u.workspaceId)?.name,
      },
    });
  }

  const session = await authSession(req);
  // Keep the response body stable for JSON-only clients while returning the
  // semantically correct status for a missing/expired session or a banned account.
  if (!session) return NextResponse.json({ user: null }, { status: 401 });

  return NextResponse.json({ user: withEffectivePlan(req, session.user) });
}

/**
 * `plan` in API responses is the **effective** plan of the caller's current
 * workspace: multi-tenant upgrades are written to the workspace (P4-3
 * `setWorkspacePlan`). 2026-11-30: the per-user `users.plan` column is gone, so
 * the workspace is the only source (a user-level column reported every member
 * except the payer as "free").
 */
function withEffectivePlan(req: Request, user: User) {
  return { ...sanitize(user), plan: effectiveWorkspacePlan(req, user) };
}

// PATCH /api/auth/me - update profile (name) and/or password
// Body: { name?, currentPassword?, newPassword? }
async function handlePATCH(req: Request) {
  const session = await authSession(req);
  if (!session) {
    return NextResponse.json({ error: "未登录" }, { status: 401 });
  }
  const id = session.user.id;

  const parsed = await parseBody(req, UpdateProfileRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Nothing to update
  if (body.name === undefined && !body.newPassword && body.locale === undefined) {
    return NextResponse.json({ error: "没有需要更新的字段" }, { status: 400 });
  }

  const result = await updateUser(id, {
    name: body.name,
    currentPassword: body.currentPassword,
    newPassword: body.newPassword,
    locale: body.locale,
  });

  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  // Re-issue JWT so the token carries the updated name.
  // 第 0 批止血：重签前先吊销上一枚 token 的 jti（会话轮换）。否则旧 token
  // 在改密/改名后仍然有效，且之后的注销只会拉黑新 jti —— 旧 token 变成一条
  // 无法撤销的 7 天影子会话。
  if (session.jti) revokeJti(session.jti);
  const token = await createToken({
    id: result.id,
    email: result.email,
    name: result.name,
    role: result.role,
  });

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
  const session = await authSession(req);
  if (!session) {
    return NextResponse.json({ error: "未登录" }, { status: 401 });
  }

  const user = session.user;

  // Prevent the only owner from deleting their account (team would be
  // left ownerless). In a real app this would check for other owners.
  if (user.role === "owner") {
    return NextResponse.json(
      { error: "Owner 账户不可删除，请先转移所有权" },
      { status: 403 }
    );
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

  // Delete all user data across stores.
  for (const kb of listKbs(user.id)) await deleteKb(kb.id);
  deleteAllConversations(user.id);
  deleteAllTasks(user.id);
  deleteSecurityData(user.id);
  deleteBillingData(user.id);
  deleteUser(user.id);

  const res = NextResponse.json({ ok: true });
  res.cookies.set("kai-token", "", { httpOnly: true, maxAge: 0, path: "/" });
  return res;
}

// P6-1: request tracing + SLI metrics.
export async function GET(req: Request) {
  return withApiTrace(req, "api /api/auth/me GET", () => handleGET(req));
}
export async function PATCH(req: Request) {
  return withApiTrace(req, "api /api/auth/me PATCH", () => handlePATCH(req));
}
export async function DELETE(req: Request) {
  return withApiTrace(req, "api /api/auth/me DELETE", () => handleDELETE(req));
}
