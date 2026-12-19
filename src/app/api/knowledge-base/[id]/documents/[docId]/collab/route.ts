import { NextResponse } from "next/server";
import { getDocument, getKb, canViewDoc, canEditDoc } from "@/lib/kb/store";
import { getRequestUser } from "@/lib/auth/guard";
import { kbRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { getCollabState, applyCollabUpdate } from "@/lib/collab/y-state";
import { withApiTrace } from "@/lib/obs/trace";
import { CollabUpdateRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiError, apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; docId: string }> };

async function loadDoc(req: Request, id: string, docId: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const doc = getDocument(docId);
  if (!doc || doc.kbId !== id) {
    return { error: apiNotFound("文档不存在") };
  }
  const kb = getKb(doc.kbId);
  if (!kb) return { error: apiNotFound("知识库不存在") };
  if (kb.workspaceId !== u.workspaceId) {
    return { error: apiForbidden("无权访问") };
  }
  const rl = await kbRateLimit(id);
  if (!rl.allowed) return { error: rateLimitResponse(rl, "kb") };
  return { u, doc, kb };
}

// GET .../collab — Yjs bootstrap: full update + state vector.
async function handleGET(req: Request, { params }: Params) {
  const { id, docId } = await params;
  const r = await loadDoc(req, id, docId);
  if ("error" in r) return r.error;
  if (!canViewDoc(r.kb, r.doc, r.u.id, r.u.workspaceId)) {
    return apiForbidden("无权访问");
  }
  const state = getCollabState(docId);
  if (!state) return apiNotFound("文档不存在");
  return NextResponse.json(state);
}

// POST .../collab { update } — merge one Yjs update and broadcast it.
async function handlePOST(req: Request, { params }: Params) {
  const { id, docId } = await params;
  const r = await loadDoc(req, id, docId);
  if ("error" in r) return r.error;
  if (!canEditDoc(r.kb, r.doc, r.u.id, r.u.workspaceId)) {
    return apiForbidden("无编辑权限");
  }
  const parsed = await parseBody(req, CollabUpdateRequest);
  if (!parsed.ok) return parsed.response;
  const result = applyCollabUpdate(docId, parsed.data.update, r.u.name || r.u.email);
  if (!result.ok) {
    if (result.reason === "not_found") {
      return apiNotFound("文档不存在");
    }
    return result.reason === "too_large"
      ? apiError(413, "payload_too_large", "更新过大")
      : apiBadRequest("更新格式无效");
  }
  return NextResponse.json({ ok: true, version: result.version });
}

export async function GET(req: Request, ctx: Params) {
  return withApiTrace(req, "api /api/knowledge-base/[id]/documents/[docId]/collab GET", () =>
    handleGET(req, ctx)
  );
}
export async function POST(req: Request, ctx: Params) {
  return withApiTrace(req, "api /api/knowledge-base/[id]/documents/[docId]/collab POST", () =>
    handlePOST(req, ctx)
  );
}
