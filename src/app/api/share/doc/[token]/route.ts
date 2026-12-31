import { checkDocShare } from "@/lib/kb/doc-share";
import { publicShareRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { clientIpFromHeaders } from "@/lib/security/client-ip";
import { withRoute } from "@/lib/http/route";
import { apiError } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

// GET /api/share/doc/[token] - PUBLIC access to a shared document.
// No authentication: the share token itself is the credential. Error codes
// follow the Agent share convention: 410 expired / 401 need password /
// 403 view limit exhausted / 404 unknown or revoked.
// Only a text preview (first 3000 chars) is exposed - full content stays in
// the knowledge base.
export const GET = withRoute("GET /api/share/doc/[token]", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const rl = await publicShareRateLimit(clientIpFromHeaders(req.headers));
  if (!rl.allowed) return rateLimitResponse(rl, "share");
  const { token } = await params;
  // Prefer the header (query strings leak into access logs / Referer).
  // Query is kept for backwards compatibility with already-shared links.
  const password =
    req.headers.get("x-share-password") ??
    new URL(req.url).searchParams.get("password") ??
    undefined;
  const result = checkDocShare(token, password);

  if (!result.ok) {
    return apiError(result.status, result.code, "分享链接不可用");
  }

  const { share, doc } = result;
  return Response.json({
    name: doc.name,
    type: doc.type,
    size: doc.size,
    uploadedAt: doc.uploadedAt,
    content: (doc.content ?? "").slice(0, 3000),
    expiresAt: share.expiresAt ?? null,
    views: share.views,
    maxViews: share.maxViews ?? null,
    createdBy: share.createdBy,
  });
}
