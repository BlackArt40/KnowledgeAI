// ---------------------------------------------------------------------------
// Presence (P4-1): team member online/offline state.
//
// A user is ONLINE while at least one of their SSE presence streams is open.
// Multiple tabs share one entry (connection refcount), so closing one tab does
// not mark the user offline. The route refreshes lastSeen on every heartbeat;
// entries without a heartbeat for PRESENCE_TTL_MS are dropped (half-open
// connections where the abort signal never arrives). Every actual change
// broadcasts the full online list on the workspace's `presence:<workspaceId>`
// channel.
//
// Tenant isolation: members are bucketed by workspace and events are published
// per workspace, so one tenant never sees another tenant's online names/emails.
// ---------------------------------------------------------------------------

import { publish } from "./bus";
import { createConnectionRegistry } from "./connections";

export const PRESENCE_CHANNEL = "presence";
const PRESENCE_TTL_MS = 60_000;

/** Channel carrying one workspace's presence events. */
export function presenceChannel(workspaceId: string): string {
  return `${PRESENCE_CHANNEL}:${workspaceId}`;
}

export interface PresenceUser {
  userId: string;
  name: string;
  email: string;
  lastSeen: number;
}

interface TeamMember {
  id: string;
  name: string;
  email: string;
}

function publishPresence(workspaceId: string): void {
  publish(presenceChannel(workspaceId), { type: "presence", online: getOnlineUsers(workspaceId) });
}

const registry = createConnectionRegistry<TeamMember>("presence", {
  ttlMs: PRESENCE_TTL_MS,
  sweepMs: 20_000,
  onChange: publishPresence,
});

/** Mark a presence stream as open. Returns the matching disconnect handler. */
export function connectPresence(
  workspaceId: string,
  userId: string,
  name: string,
  email: string
): () => void {
  return registry.connect(workspaceId, { id: userId, name, email });
}

/** Refresh lastSeen (called from the route heartbeat while the stream is open). */
export function touchPresence(workspaceId: string, userId: string): void {
  registry.touch(workspaceId, userId);
}

/** Currently online users of a workspace (stale entries pruned by TTL). */
export function getOnlineUsers(workspaceId: string): PresenceUser[] {
  return registry.list(workspaceId).map(({ member, lastSeen }) => ({
    userId: member.id,
    name: member.name,
    email: member.email,
    lastSeen,
  }));
}

/** Whether a given user id is currently online in this workspace. */
export function isOnline(workspaceId: string, userId: string): boolean {
  return getOnlineUsers(workspaceId).some((u) => u.userId === userId);
}
