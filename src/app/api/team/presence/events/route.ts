import { getRequestUser } from "@/lib/auth/guard";
import { subscribe } from "@/lib/realtime/bus";
import {
  connectPresence,
  getOnlineUsers,
  presenceChannel,
  touchPresence,
} from "@/lib/realtime/presence";
import { createSseResponse, resolveSseIdleTimeoutMs } from "@/lib/sse-produce";
import { log } from "@/lib/obs/log";

export const dynamic = "force-dynamic";

// GET /api/team/presence/events - realtime team presence stream (P4-1).
// Opening this stream marks the user ONLINE; closing it decrements the
// connection count, and the user goes OFFLINE only when the last stream
// closes. Events: { type: "presence", online: PresenceUser[] } (full list on
// every change, teams are small). An initial snapshot is sent on connect.
// P1: presence is tenant-scoped - only the caller's workspace members are
// tracked and broadcast (no cross-tenant names/emails).
export async function GET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return Response.json({ error: "未登录" }, { status: 401 });

  return createSseResponse(
    req,
    (sse) => {
      // Subscribe before registering so this stream also sees the snapshot
      // published by its own connect (and any concurrent change).
      const unsubscribe = subscribe(presenceChannel(u.workspaceId), (event) => {
        sse.send(event);
      });
      const leave = connectPresence(u.workspaceId, u.id, u.name, u.email);
      // Initial snapshot so the client renders presence without waiting for a change.
      sse.send({ type: "presence", online: getOnlineUsers(u.workspaceId) });
      return () => {
        unsubscribe();
        leave();
      };
    },
    {
      // Keep the connection alive and refresh the presence TTL; without this a
      // long-lived tab expires after 60s.
      onHeartbeat: () => touchPresence(u.workspaceId, u.id),
      // 心跳写入成功即视为连接仍在活动：presence 流没有上游任务会「静默卡住」，
      // 若按业务事件计时，健康的常驻标签页会周期性被踢下线（全员在线列表抖动）。
      // 半开连接仍由 presence TTL（60s 无心跳）兜底。
      heartbeatResetsIdle: true,
      // 统一空闲超时口径：连续这么久没有任何一帧成功写回客户端就收尾。
      timeoutMs: resolveSseIdleTimeoutMs("PRESENCE_STREAM_TIMEOUT_SECONDS"),
      onTimeout: (sse) => {
        log.warn({ userId: u.id }, "[presence] stream idle timeout");
        // 收尾帧复用既有 presence 事件（不新增事件类型），客户端据此刷新后重连。
        sse.send({ type: "presence", online: getOnlineUsers(u.workspaceId) });
        sse.close();
      },
    }
  );
}
