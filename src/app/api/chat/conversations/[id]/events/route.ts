import { getConversation } from "@/lib/chat/store";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { subscribe } from "@/lib/realtime/bus";
import { createSseResponse } from "@/lib/sse-produce";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// GET /api/chat/conversations/[id]/events - live message stream for SHARED
// conversations (P4-1 collaborative Q&A). Only shared conversations are
// streamable, and only by team members who can view the underlying KB.
// Events: { type: "message", message } - one per new chat message.
// Trace ends when the stream opens (SSE lifetime is not part of the SLI).
export const GET = withRoute("GET /api/chat/conversations/[id]/events", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const conv = getConversation(id);
  if (!conv) return apiNotFound("会话不存在");
  if (!conv.shared) return apiForbidden("该会话未共享");
  const kb = getKb(conv.kbId);
  if (!kb || !canAccessKb(u, kb))
    return apiForbidden("无权访问");

  return createSseResponse(req, (sse) => {
    const unsubscribe = subscribe(`conv:${id}`, (event) => {
      sse.send(event);
    });
    sse.send({ type: "init", conversationId: id });
    return unsubscribe;
  });
}
