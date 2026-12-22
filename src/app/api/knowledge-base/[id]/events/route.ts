import { loadKb } from "@/lib/kb/route-access";
import { subscribe } from "@/lib/realtime/bus";
import { getKbViewers, joinKbViewers, touchKbViewers } from "@/lib/realtime/viewers";
import { createSseResponse } from "@/lib/sse-produce";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// GET /api/knowledge-base/[id]/events - realtime KB change stream.
// SSE events: { type: "settings" | "docs" | "doc_status" | "doc_deleted" |
//               "doc_access" | "deleted" | "viewers" } (+ the initial
//               { type: "init", viewers }).
// Anyone with KB view permission sees live changes made by other members.
// "viewers" carries the members currently on this KB page, so the page can
// show who else is looking at the same data.
// The proxy skips long-lived `/events` streams for rate limiting, so the
// per-KB tier is enforced here (same pattern as /api/chat).
// Renamed from /api/kb/[id]/events so the whole KB surface lives
// under one prefix; the Vue client (frontend/src/lib/kb-events.ts) and
// scripts/smoke/test-realtime.ts are the only consumers.
// Trace ends when the stream opens (SSE lifetime is not part of the SLI).
export const GET = withRoute("GET /api/knowledge-base/[id]/events", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadKb(req, id);
  if (!r.ok) return r.error;
  const u = r.user;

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
