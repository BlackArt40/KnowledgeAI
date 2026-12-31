import { handleAgentRun } from "@/lib/agent/run-handler";
import { authorize } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// POST /api/agent/run -> text/event-stream
// Request tracing + SLI metrics (autoEnd - the SSE stream here only
// relays bus events; the heavy work runs in the queue under the traceId).
// Single API surface: API-key callers must hold `agent:run`.
export const POST = withRoute("POST /api/agent/run", async (req: Request) => {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "agent:run",
    permission: "agent.run",
  });
  if (auth.error) return auth.error;
  return handleAgentRun(req, { allowApiKey: true, user: auth.user });
});
