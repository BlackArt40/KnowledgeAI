// ---------------------------------------------------------------------------
// WorkspaceMember store — single runtime authority for tenant membership and
// workspace role (C1).
//
// Shape: Map<workspaceId, Map<userId, WorkspaceMemberRecord>> on
// globalThis.__KAI_WORKSPACE_MEMBER_STORE__. `Workspace.memberIds` is kept as a
// derived in-memory mirror by `workspace/store.ts` for call sites that read it.
// Platform `User.role` is global (platform admin vs ordinary account) and is
// NEVER consulted here or rewritten by workspace role changes.
// ---------------------------------------------------------------------------

import type { Role } from "@/lib/roles";
import { createEmptyWorkspaceMemberStore } from "@/lib/db/store-factories";

export interface WorkspaceMemberRecord {
  workspaceId: string;
  userId: string;
  role: Role;
  joinedAt: number;
}

type WorkspaceMemberStore = Map<string, Map<string, WorkspaceMemberRecord>>;
const g = globalThis as unknown as { __KAI_WORKSPACE_MEMBER_STORE__?: WorkspaceMemberStore };

export function hasWorkspaceMemberStore(): boolean {
  return g.__KAI_WORKSPACE_MEMBER_STORE__ !== undefined;
}

function memberStore(): WorkspaceMemberStore {
  if (!g.__KAI_WORKSPACE_MEMBER_STORE__) {
    g.__KAI_WORKSPACE_MEMBER_STORE__ = createEmptyWorkspaceMemberStore();
  }
  return g.__KAI_WORKSPACE_MEMBER_STORE__;
}

export function getWorkspaceMemberRecord(
  workspaceId: string,
  userId: string
): WorkspaceMemberRecord | undefined {
  return memberStore().get(workspaceId)?.get(userId);
}

export function getWorkspaceMemberRole(
  workspaceId: string,
  userId: string
): Role | undefined {
  return getWorkspaceMemberRecord(workspaceId, userId)?.role;
}

export function listWorkspaceMemberRecords(workspaceId: string): WorkspaceMemberRecord[] {
  return [...(memberStore().get(workspaceId)?.values() ?? [])].sort(
    (a, b) => a.joinedAt - b.joinedAt
  );
}

/** In-memory write only; callers must persist to DB first. */
export function setWorkspaceMemberLocal(record: WorkspaceMemberRecord): void {
  const s = memberStore();
  let inner = s.get(record.workspaceId);
  if (!inner) {
    inner = new Map();
    s.set(record.workspaceId, inner);
  }
  inner.set(record.userId, { ...record });
}

/** In-memory delete only; callers must delete in DB first. */
export function deleteWorkspaceMemberLocal(workspaceId: string, userId: string): void {
  const s = memberStore();
  const inner = s.get(workspaceId);
  if (!inner) return;
  inner.delete(userId);
  if (inner.size === 0) s.delete(workspaceId);
}

/** Replace the whole member map (store bootstrap / hydration rebuild). */
export function replaceWorkspaceMembersLocal(
  records: Iterable<WorkspaceMemberRecord>
): void {
  const next = createEmptyWorkspaceMemberStore();
  for (const r of records) {
    let inner = next.get(r.workspaceId);
    if (!inner) {
      inner = new Map();
      next.set(r.workspaceId, inner);
    }
    inner.set(r.userId, { ...r });
  }
  g.__KAI_WORKSPACE_MEMBER_STORE__ = next;
}
