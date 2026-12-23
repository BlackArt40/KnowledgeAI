import { NextResponse } from "next/server";
import { getKb, getDocument, canViewDoc, canEditDoc, setDocumentAccess } from "@/lib/kb/store";
import { deleteDocument } from "@/lib/kb/lifecycle";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { notifyKbOwner } from "@/lib/team/notify";
import { SetDocAccessRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import {
  apiForbidden,
  apiInternalError,
  apiNotFound,
  apiUnauthorized,
} from "@/lib/http/errors";
import { log } from "@/lib/observability/log";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; docId: string }> };

// Document-level permission checks on top of the KB checks.
// The workspace boundary is passed for EVERY verb - a GET that omitted it
// let a user from another tenant read the doc metadata AND content.
async function loadDoc(req: Request, docId: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const doc = getDocument(docId);
  if (!doc) return { error: apiNotFound("文档不存在") };
  const kb = getKb(doc.kbId);
  if (!kb) return { error: apiNotFound("知识库不存在") };
  if (!canViewDoc(kb, doc, u.id, u.workspaceId))
    return { error: apiForbidden("无权访问") };
  return { u, doc, kb };
}

// GET /api/knowledge-base/[id]/documents/[docId] — poll a single doc's status
export const GET = withRoute("GET /api/knowledge-base/[id]/documents/[docId]", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { docId } = await params;
  const r = await loadDoc(req, docId);
  if ("error" in r) return r.error;
  return NextResponse.json({ doc: r.doc });
}

// PATCH /api/knowledge-base/[id]/documents/[docId] — set document-level access
// { access: "view" | "edit" | "private" | null } (edit permission).
// null clears the override (inherit KB access). Audited via doc.access_change.
export const PATCH = withRoute("PATCH /api/knowledge-base/[id]/documents/[docId]", handlePATCH);
async function handlePATCH(req: Request, { params }: Params) {
  const { docId } = await params;
  const r = await loadDoc(req, docId);
  if ("error" in r) return r.error;
  if (!canEditDoc(r.kb, r.doc, r.u.id, r.u.workspaceId))
    return apiForbidden("无编辑权限");
  const parsed = await parseBody(req, SetDocAccessRequest);
  if (!parsed.ok) return parsed.response;
  const { access } = parsed.data;
  const prev = r.doc.access ?? null;
  const updated = setDocumentAccess(docId, access);
  if (!updated) return apiNotFound("文档不存在");
  recordAudit({
    actorId: r.u.id,
    actor: r.u.name,
    action: "doc.access_change",
    target: r.doc.name,
    detail: `文档权限由 ${prev ?? "继承"} 调整为 ${access ?? "继承"}`,
  });
  notifyKbOwner(
    r.kb.ownerId,
    {
      title: "文档权限已更新",
      body: `${r.u.name} 将「${r.doc.name}」的权限调整为 ${access ?? "继承"}`,
      link: `/knowledge-base/${r.kb.id}`,
    },
    { exceptUserId: r.u.id }
  );
  return NextResponse.json({ doc: updated });
}

// DELETE /api/knowledge-base/[id]/documents/[docId] — edit-level permission
export const DELETE = withRoute("DELETE /api/knowledge-base/[id]/documents/[docId]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const { docId } = await params;
  const r = await loadDoc(req, docId);
  if ("error" in r) return r.error;
  if (!canEditDoc(r.kb, r.doc, r.u.id, r.u.workspaceId))
    return apiForbidden("无编辑权限");
  let ok: boolean;
  try {
    ok = await deleteDocument(docId);
  } catch (err) {
    // DB 删除失败时内存未动，明确返回 5xx 让客户端重试（幂等）。
    log.error({ err, docId }, "[kb] deleteDocument failed");
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("文档不存在");
  recordAudit({
    actorId: r.u.id,
    actor: r.u.name,
    action: "doc.delete",
    target: r.doc.name,
    detail: `删除文档（知识库：${r.kb.name}）`,
  });
  return NextResponse.json({ ok: true });
}
