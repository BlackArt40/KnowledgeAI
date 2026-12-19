import { getRequestUser } from "@/lib/auth/guard";
import { createSseResponse } from "@/lib/sse-produce";
import { subscribe } from "@/lib/realtime/bus";
import { listNotifications, unreadCount, userChannel } from "@/lib/notifications/store";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/notifications/events - realtime inbox stream.
//
// Frames:
//   init          { notifications, unread }          ← connection snapshot
//   notification  { notification, unread }           ← new inbox item
//   unread        { unread }                         ← read / delete updates
//
// The frontend keeps its 30s poll as a fallback: when this stream is open it
// stops polling, and resumes the timer if the connection drops. Route-level
// teardown is shared by the abort listener and stream cancellation.
// Trace ends when the stream opens (SSE lifetime is not part of the SLI).
export const GET = withRoute("GET /api/notifications/events", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  return createSseResponse(req, (sse) => {
    // Subscribe before the snapshot so an event created between the two cannot
    // be lost (an extra snapshot frame would only be a duplicate).
    const unsubscribe = subscribe(userChannel(u.id), (event) => {
      sse.send(event);
    });

    sse.send({
      type: "init",
      notifications: listNotifications(u.id, 10),
      unread: unreadCount(u.id),
    });

    return unsubscribe;
  });
}
