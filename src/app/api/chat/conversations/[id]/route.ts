import { NextResponse } from "next/server";
import {
  getConversation,
  deleteConversation,
  setConversationShared,
  setConversationArchived,
  setConversationTags,
} from "@/lib/chat/store";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withApiTrace } from "@/lib/obs/trace";
import { UpdateConversationRequest } from "@kai/shared/contracts/chat";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiForbidden, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// A conversation is owned by its creator (per-user isolation). Shared
// conversations are additionally readable by team members who can view the KB.
// P4-3: everything is additionally scoped to the caller's workspace.
function owns(conv: { userId?: string; workspaceId: string } | undefined, uid: string, workspaceId: string) {
  return conv && conv.workspaceId === workspaceId && (!conv.userId || conv.userId === uid);
}

/** Team member with KB view permission can read a shared conversation (P4-1),
 *  within the same workspace (P4-3). */
function canReadShared(conv: { kbId: string; shared?: boolean; workspaceId: string }, uid: string, workspaceId: string): boolean {
  if (!conv.shared || conv.workspaceId !== workspaceId) return false;
  const kb = getKb(conv.kbId);
  return !!kb && canAccessKb({ id: uid, workspaceId }, kb);
}

// GET /api/chat/conversations/[id] - owner, or team members for shared ones
async function handleGET(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const conv = getConversation(id);
  if (!conv) return apiNotFound("会话不存在");
  if (!owns(conv, u.id, u.workspaceId) && !canReadShared(conv, u.id, u.workspaceId))
    return apiForbidden("无权访问");
  return NextResponse.json({ conversation: conv });
}

// PATCH /api/chat/conversations/[id] - owner only. Supports:
//   { shared: boolean }   (P4-1 team share)
//   { archived: boolean } (P5-3 archive / restore)
//   { tags: string[] }    (P5-3 tag grouping)
async function handlePATCH(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const parsed = await parseBody(req, UpdateConversationRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const conv = getConversation(id);
  if (!conv) return apiNotFound("会话不存在");
  if (!owns(conv, u.id, u.workspaceId)) return apiForbidden("无权访问");

  let updated = conv;
  if (typeof body.shared === "boolean") updated = setConversationShared(id, body.shared) ?? updated;
  if (typeof body.archived === "boolean") updated = setConversationArchived(id, body.archived) ?? updated;
  if (Array.isArray(body.tags)) updated = setConversationTags(id, body.tags) ?? updated;
  if (updated === conv && !("shared" in body) && !("archived" in body) && !("tags" in body)) {
    return apiBadRequest("缺少可更新字段（shared / archived / tags）");
  }
  return NextResponse.json({ conversation: updated });
}

// DELETE /api/chat/conversations/[id]
async function handleDELETE(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const conv = getConversation(id);
  if (!conv) return apiNotFound("会话不存在");
  if (!owns(conv, u.id, u.workspaceId)) return apiForbidden("无权访问");
  let ok: boolean;
  try {
    ok = await deleteConversation(id);
  } catch {
    // P1-2：DB 删除失败时内存未动，返回 5xx 让客户端重试（幂等）。
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("会话不存在");
  return NextResponse.json({ ok: true });
}

// P6-1: request tracing + SLI metrics.
export async function GET(req: Request, ctx: Params) {
  return withApiTrace(req, "api /api/chat/conversations/[id] GET", () => handleGET(req, ctx));
}
export async function PATCH(req: Request, ctx: Params) {
  return withApiTrace(req, "api /api/chat/conversations/[id] PATCH", () => handlePATCH(req, ctx));
}
export async function DELETE(req: Request, ctx: Params) {
  return withApiTrace(req, "api /api/chat/conversations/[id] DELETE", () => handleDELETE(req, ctx));
}
