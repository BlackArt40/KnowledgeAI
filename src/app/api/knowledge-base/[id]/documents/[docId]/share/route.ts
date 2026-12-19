import { NextResponse } from "next/server";
import { getKb, getDocument, canEditDoc } from "@/lib/kb/store";
import {
  createDocShare,
  getDocShareByDoc,
  revokeDocShareByDoc,
} from "@/lib/kb/doc-share";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { notifyKbOwner } from "@/lib/team/notify";
import { DocShareRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; docId: string }> };

// GET /api/knowledge-base/[id]/documents/[docId]/share
// Returns the active share link config (token + settings), if any.
export const GET = withRoute("GET /api/knowledge-base/[id]/documents/[docId]/share", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { docId } = await params;
  const doc = getDocument(docId);
  if (!doc) return apiNotFound("文档不存在");
  const kb = getKb(doc.kbId);
  if (!kb || !canEditDoc(kb, doc, u.id, u.workspaceId))
    return apiForbidden("无编辑权限");
  const share = getDocShareByDoc(docId);
  return NextResponse.json({ share: share ? { ...share, passwordHash: undefined } : null });
}

// POST /api/knowledge-base/[id]/documents/[docId]/share
// { expiresAt?, password?, maxViews? } - create or replace the share link.
export const POST = withRoute("POST /api/knowledge-base/[id]/documents/[docId]/share", handlePOST);
async function handlePOST(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { docId } = await params;
  const doc = getDocument(docId);
  if (!doc) return apiNotFound("文档不存在");
  const kb = getKb(doc.kbId);
  if (!kb || !canEditDoc(kb, doc, u.id, u.workspaceId))
    return apiForbidden("无编辑权限");

  const parsed = await parseBody(req, DocShareRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const share = createDocShare({
    docId,
    createdBy: u.id,
    expiresAt: body.expiresAt ?? undefined,
    password: body.password ?? undefined,
    maxViews: body.maxViews ?? undefined,
  });
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "sharelink.create",
    target: doc.name,
    detail: `创建文档分享链接（${share.expiresAt ? "限时" : "永久"}${share.passwordHash ? " + 密码" : ""}${share.maxViews !== undefined ? `，最多 ${share.maxViews} 次` : ""}）`,
  });
  notifyKbOwner(
    kb.ownerId,
    {
      title: "文档公开分享链接已创建",
      body: `${u.name} 为「${doc.name}」创建了公开分享链接`,
      link: `/knowledge-base/${kb.id}`,
    },
    { exceptUserId: u.id }
  );
  // Never return the stored password hash (only the owner-facing config).
  const { passwordHash: _hash, ...safe } = share;
  return NextResponse.json({ share: safe }, { status: 201 });
}

// DELETE /api/knowledge-base/[id]/documents/[docId]/share - revoke the link
export const DELETE = withRoute("DELETE /api/knowledge-base/[id]/documents/[docId]/share", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { docId } = await params;
  const doc = getDocument(docId);
  if (!doc) return apiNotFound("文档不存在");
  const kb = getKb(doc.kbId);
  if (!kb || !canEditDoc(kb, doc, u.id, u.workspaceId))
    return apiForbidden("无编辑权限");
  const ok = revokeDocShareByDoc(docId);
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "sharelink.revoke",
    target: doc.name,
    detail: "撤销文档分享链接",
  });
  notifyKbOwner(
    kb.ownerId,
    {
      title: "文档公开分享链接已撤销",
      body: `${u.name} 撤销了「${doc.name}」的公开分享链接`,
      link: `/knowledge-base/${kb.id}`,
    },
    { exceptUserId: u.id }
  );
  return NextResponse.json({ ok });
}
