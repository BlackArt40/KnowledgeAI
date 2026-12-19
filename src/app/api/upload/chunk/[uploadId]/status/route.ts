import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { getSession } from "@/lib/upload/store";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ uploadId: string }> };

// GET /api/upload/chunk/[uploadId]/status
// Returns which chunks have been received (for resume support).
export const GET = withRoute("GET /api/upload/chunk/[uploadId]/status", handleGET);
async function handleGET(_req: Request, { params }: Params) {
  const u = await getRequestUser(_req);
  if (!u) return apiUnauthorized();
  const { uploadId } = await params;

  const session = getSession(uploadId);
  if (!session) return apiNotFound("上传会话不存在或已过期");
  if (session.userId !== u.id) return apiForbidden("无权限");

  return NextResponse.json({
    uploadId,
    filename: session.filename,
    fileSize: session.fileSize,
    totalChunks: session.totalChunks,
    receivedChunks: Array.from(session.receivedChunks).sort((a, b) => a - b),
    complete: session.receivedChunks.size === session.totalChunks,
  });
}
