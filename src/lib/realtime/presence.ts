// ---------------------------------------------------------------------------
// Presence (P4-1): team member online/offline state, scoped per workspace.
//
// A user is ONLINE while at least one of their SSE presence streams is open.
// Multiple tabs share one entry (connection refcount), so closing one tab does
// not mark the user offline. The route refreshes lastSeen on every heartbeat;
// entries without a heartbeat for PRESENCE_TTL_MS are dropped (half-open
// connections where the abort signal never arrives). Every actual change
// broadcasts the full online list for that workspace ONLY on its workspace
// channel (tenants must never see each other's names/emails).
// ---------------------------------------------------------------------------

import { publish } from "./bus";
import { createConnectionRegistry } from "./connections";

const PRESENCE_CHANNEL_PREFIX = "presence:";
const GROUP_PREFIX = "team:";
const PRESENCE_TTL_MS = 60_000;

export function presenceChannel(workspaceId: string): string {
  return `${PRESENCE_CHANNEL_PREFIX}${workspaceId}`;
}

function groupFor(workspaceId: string): string {
  return `${GROUP_PREFIX}${workspaceId}`;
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

function publishPresence(group: string): void {
  if (!group.startsWith(GROUP_PREFIX)) return;
  const workspaceId = group.slice(GROUP_PREFIX.length);
  publish(presenceChannel(workspaceId), {
    type: "presence",
    online: getOnlineUsers(workspaceId),
  });
}

const registry = createConnectionRegistry<TeamMember>("presence", {
  ttlMs: PRESENCE_TTL_MS,
  sweepMs: 20_000,
  onChange: publishPresence,
});

/** Mark a presence stream as open. Returns the matching disconnect handler. */
export function connectPresence(
  userId: string,
  name: string,
  email: string,
  workspaceId: string
): () => void {
  return registry.connect(groupFor(workspaceId), { id: userId, name, email });
}

/** Refresh lastSeen (called from the route heartbeat while the stream is open). */
export function touchPresence(userId: string, workspaceId: string): void {
  registry.touch(groupFor(workspaceId), userId);
}

/** Currently online users of one workspace (stale entries pruned by TTL). */
export function getOnlineUsers(workspaceId: string): PresenceUser[] {
  return registry.list(groupFor(workspaceId)).map(({ member, lastSeen }) => ({
    userId: member.id,
    name: member.name,
    email: member.email,
    lastSeen,
  }));
}

/** Whether a given user id is currently online in the given workspace. */
export function isOnline(userId: string, workspaceId: string): boolean {
  return getOnlineUsers(workspaceId).some((u) => u.userId === userId);
}
