// P7-2: versioned content-document endpoint - create a KB document directly
// from text (no multipart). Used by the VS Code extension (workspace sync)
// and the Notion/Confluence import connectors. Scope: kb:write.
import { NextResponse } from "next/server";
import { getKb, addDocument, listDocuments } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { requireApiKeyScope } from "@/lib/apikeys/scopes";
import { withApiTrace } from "@/lib/obs/trace";
import { CreateDocumentRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import { apiError, apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

const MAX_CONTENT_CHARS = 2 * 1024 * 1024; // mirror the multipart text cap

async function handlePOST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await getRequestUser(req, { allowApiKey: true });
  if (!u) return apiUnauthorized();
  const scope = await requireApiKeyScope(req, "kb:write");
  if (scope.error) return scope.error;

  const { id } = await params;
  const kb = getKb(id);
  if (!kb) return apiNotFound("知识库不存在");
  if (!canAccessKb(u, kb, "edit")) {
    return apiForbidden("无编辑权限");
  }

  const parsed = await parseBody(req, CreateDocumentRequest);
  if (!parsed.ok) return parsed.response;
  const { name, content } = parsed.data;
  if (content.length > MAX_CONTENT_CHARS) {
    return apiError(413, "payload_too_large", "文档内容过大");
  }
  // Idempotency for sync-style imports: a document with the same name in the
  // KB is a duplicate - 409 so clients (VS Code workspace sync) can skip it.
  if (listDocuments(id).some((d) => d.name === name)) {
    return apiError(409, "conflict", "同名文档已存在");
  }

  const doc = addDocument({ kbId: id, name, size: content.length, content });
  return NextResponse.json({ doc }, { status: 201 });
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withApiTrace(req, "api /api/knowledge-base/[id]/documents POST", () => handlePOST(req, ctx));
}
