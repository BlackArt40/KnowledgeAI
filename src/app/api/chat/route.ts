import { handleChatRequest } from "@/lib/chat/ask";
import { authorize } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import type { ApiTraceHandle } from "@/lib/observability/trace";

export const dynamic = "force-dynamic";

// Request tracing + SLI metrics. autoEnd is disabled because the SSE
// stream outlives the returned Response - handleChatRequest finalizes the
// trace in the stream's finally (or on early-exit paths).
//
// Single API surface: API-key callers (SDK / widget / extensions)
// must hold the `chat:read` scope; JWT sessions pass through untouched.
export const POST = withRoute(
  "POST /api/chat",
  async (req: Request, _ctx: unknown, trace: ApiTraceHandle) => {
    const auth = await authorize(req, { allowApiKey: true, apiKeyScope: "chat:read" });
    if (auth.error) {
      trace.end(auth.error.status);
      return auth.error;
    }
    return handleChatRequest(req, trace, {
      endpoint: "/api/chat",
      allowApiKey: true,
      user: auth.user,
      apiKey: auth.apiKey,
    });
  },
  { autoEnd: false }
);
