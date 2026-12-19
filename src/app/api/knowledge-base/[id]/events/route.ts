import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { subscribe } from "@/lib/realtime/bus";
import { getKbViewers, joinKbViewers, touchKbViewers } from "@/lib/realtime/viewers";
import { kbRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { createSseResponse } from "@/lib/sse-produce";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// GET /api/knowledge-base/[id]/events - realtime KB change stream (P4-1).
// SSE events: { type: "settings" | "docs" | "doc_status" | "doc_deleted" |
//               "doc_access" | "deleted" | "viewers" } (+ the initial
//               { type: "init", viewers }).
// Anyone with KB view permission sees live changes made by other members.
// "viewers" carries the members currently on this KB page, so the page can
// show who else is looking at the same data.
// The proxy skips long-lived `/events` streams for rate limiting, so the
// per-KB tier is enforced here (same pattern as /api/chat).
// 2026-10-23: renamed from /api/kb/[id]/events so the whole KB surface lives
// under one prefix; the Vue client (frontend/src/lib/kb-events.ts) and
// scripts/smoke/test-realtime.ts are the only consumers.
// Trace ends when the stream opens (SSE lifetime is not part of the SLI).
export const GET = withRoute("GET /api/knowledge-base/[id]/events", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const kb = getKb(id);
  if (!kb) return apiNotFound("知识库不存在");
  if (!canAccessKb(u, kb))
    return apiForbidden("无权访问");
  const rl = await kbRateLimit(id);
  if (!rl.allowed) return rateLimitResponse(rl, "kb");

  return createSseResponse(
    req,
    (sse) => {
      // Subscribe BEFORE sending anything so no event is missed.
      const unsubscribe = subscribe(`kb:${id}`, (event) => {
        sse.send(event);
      });

      sse.send({ type: "init", kbId: id, viewers: getKbViewers(id) });
      // Register after the init frame so the new stream starts from a complete
      // snapshot; join publishes the updated viewer list to everyone.
      const leaveViewers = joinKbViewers(id, u.id, u.name);
      return () => {
        unsubscribe();
        leaveViewers();
      };
    },
    {
      // Refresh the viewer TTL so a long-lived tab is not treated as dead.
      onHeartbeat: () => touchKbViewers(id, u.id),
    }
  );
}
