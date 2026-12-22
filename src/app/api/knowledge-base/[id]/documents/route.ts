import { withRoute } from "@/lib/http/route";
// Versioned content-document endpoint - create a KB document directly
// from text (no multipart). Used by the VS Code extension (workspace sync)
// and the Notion/Confluence import connectors. Scope: kb:write.
import { NextResponse } from "next/server";
import { addDocument, listDocuments } from "@/lib/kb/store";
import { loadKb } from "@/lib/kb/route-access";
import { authorize } from "@/lib/auth/guard";
import { CreateDocumentRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import { apiError } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

const MAX_CONTENT_CHARS = 2 * 1024 * 1024; // mirror the multipart text cap

async function handlePOST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorize(req, { allowApiKey: true, apiKeyScope: "kb:write" });
  if (auth.error) return auth.error;
  const u = auth.user;

  const { id } = await params;
  const r = await loadKb(req, id, { user: u, mode: "edit", rateLimit: false });
  if (!r.ok) return r.error;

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

export const POST = withRoute("api /api/knowledge-base/[id]/documents POST", handlePOST);
