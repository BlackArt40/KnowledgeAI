// ---------------------------------------------------------------------------
// Hydration - loads team / workspace / workspace-member rows from PostgreSQL
// into in-memory stores on startup. Keyset-paginated, no per-row user N+1.
// ---------------------------------------------------------------------------

import { getDb } from "../prisma";
import { getGlobalSlot } from "../global-slot";
import { persistWorkspaceMembers } from "../persist/workspace";
import type { Role } from "@/lib/roles";
import { log } from "@/lib/observability/log";
import { fetchAllByKeyset } from "./paginate";

interface HydrateUserRow {
  id: string;
  email: string;
  role?: string;
  name?: string | null;
  status?: string;
  lastLoginAt?: Date | null;
  createdAt?: Date;
}

interface HydrateUserContext {
  /** Shared user snapshot from hydrateFromDb (avoids re-scanning User per domain). */
  users?: HydrateUserRow[];
}

async function loadAllUsers(): Promise<HydrateUserRow[]> {
  const db = (await getDb())!;
  const rows: HydrateUserRow[] = [];
  await fetchAllByKeyset(
    (args) => db.user.findMany(args as Parameters<typeof db.user.findMany>[0]),
    { onBatch: (batch) => { rows.push(...batch); } }
  );
  return rows;
}

async function fetchUsersByIds(ids: string[]): Promise<HydrateUserRow[]> {
  if (ids.length === 0) return [];
  const db = (await getDb())!;
  const out: HydrateUserRow[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = await db.user.findMany({ where: { id: { in: chunk } } });
    out.push(...found);
  }
  return out;
}

/** Hydrate team + members + team audit log (throws on DB failure). */
export async function hydrateTeam(ctx?: HydrateUserContext): Promise<{ team: number; members: number; audit: number }> {
  const db = await getDb();
  if (!db) return { team: 0, members: 0, audit: 0 };
  const store = getGlobalSlot<{
    team: { id: string; name: string; logoInitial: string; plan: string; createdAt: number };
    members: Map<string, unknown>;
    audit: unknown[];
    kbAccess: Map<string, string>;
    kbMemberRoles: Map<string, Record<string, string>>;
    seeded: boolean;
  }>("__KAI_TEAM_STORE__");
  if (!store) return { team: 0, members: 0, audit: 0 };
  try {
    const teamRow = await db.team.findUnique({ where: { id: "team_default" } });
    const needsEmailMap =
      !!teamRow?.kbMemberRoles &&
      typeof teamRow.kbMemberRoles === "object" &&
      Object.values(teamRow.kbMemberRoles as Record<string, unknown>).some(
        (roles) => roles && typeof roles === "object" && Object.keys(roles as Record<string, unknown>).some((k) => k.includes("@"))
      );
    const users = ctx?.users ?? (needsEmailMap ? await loadAllUsers() : []);
    const userById = new Map(users.map((u) => [u.id, u]));

    if (teamRow) {
      store.team = {
        id: teamRow.id,
        name: teamRow.name,
        logoInitial: teamRow.logoInitial ?? "K",
        plan: teamRow.plan ?? "专业版",
        createdAt: teamRow.createdAt.getTime(),
      };
      const ka = teamRow.kbAccess;
      if (ka && typeof ka === "object") {
        for (const [k, v] of Object.entries(ka as Record<string, string>)) store.kbAccess.set(k, v);
      }
      const kmr = teamRow.kbMemberRoles;
      if (kmr && typeof kmr === "object") {
        const emailToId = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));
        for (const [kbId, roles] of Object.entries(kmr)) {
          if (roles && typeof roles === "object") {
            const converted: Record<string, string> = {};
            for (const [key, role] of Object.entries(roles as Record<string, string>)) {
              const memberKey = key.includes("@") ? emailToId.get(key.toLowerCase()) ?? key : key;
              converted[memberKey] = role;
            }
            store.kbMemberRoles.set(kbId, converted);
          }
        }
      }
    }

    // Keyset-paginate team members instead of unbounded findMany.
    const memberRows: Awaited<ReturnType<typeof db.teamMember.findMany>> = [];
    await fetchAllByKeyset(
      (args) => db.teamMember.findMany(args as Parameters<typeof db.teamMember.findMany>[0]),
      {
        where: { teamId: "team_default" },
        onBatch: (rows) => { memberRows.push(...rows); },
      }
    );
    memberRows.sort((a, b) => b.joinedAt.getTime() - a.joinedAt.getTime());

    // Resolve missing user rows in ONE batched query per 500 ids (no N+1 findUnique).
    const missingIds = [...new Set(memberRows.map((m) => m.userId).filter((id) => !userById.has(id)))];
    for (const u of await fetchUsersByIds(missingIds)) userById.set(u.id, u);

    store.members.clear();
    for (const m of memberRows) {
      const user = userById.get(m.userId);
      if (!user) continue;
      store.members.set(m.id, {
        id: m.id,
        userId: m.userId,
        name: user.name ?? "",
        email: user.email,
        role: String(m.role ?? "EDITOR").toLowerCase(),
        status: user.status === "BANNED" ? "suspended" : "active",
        lastActiveAt: user.lastLoginAt
          ? user.lastLoginAt.getTime()
          : (user.createdAt ?? m.joinedAt).getTime(),
        joinedAt: m.joinedAt.getTime(),
      });
    }

    const auditRows: Awaited<ReturnType<typeof db.auditLog.findMany>> = [];
    await fetchAllByKeyset(
      (args) => db.auditLog.findMany(args as Parameters<typeof db.auditLog.findMany>[0]),
      {
        where: { teamId: "team_default" },
        onBatch: (rows) => { auditRows.push(...rows); },
      }
    );
    auditRows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    store.audit = auditRows.map((a) => ({
      id: a.id,
      actor: a.actor ?? "",
      action: a.action,
      target: a.target ?? "",
      detail: a.detail,
      createdAt: a.createdAt.getTime(),
    }));

    return { team: teamRow ? 1 : 0, members: memberRows.length, audit: auditRows.length };
  } catch (err) {
    log.error({ err }, "[db] hydrateTeam error");
    throw err;
  }
}

// ── Workspace hydration ────────────────────────────────────────────

/**
 * Hydrate `__KAI_WORKSPACE_STORE__` strictly from DB `Workspace` rows.
 *
 * Store is cleared first: DB mode never retains a pre-existing in-memory demo
 * seed (`ws_default`) when the DB has no such row, nor merges stale in-memory
 * `memberIds`/`createdAt` into DB rows. Legacy email entries in `members` are
 * converted via User.email → User.id; `ownerId` is always included.
 */
export async function hydrateWorkspace(ctx?: HydrateUserContext): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<Map<string, unknown>>("__KAI_WORKSPACE_STORE__");
  if (!store) return 0;
  try {
    const rows: Awaited<ReturnType<typeof db.workspace.findMany>> = [];
    await fetchAllByKeyset(
      (args) => db.workspace.findMany(args as Parameters<typeof db.workspace.findMany>[0]),
      { onBatch: (batch) => { rows.push(...batch); } }
    );

    const hasLegacyEmail = rows.some((w) => (w.members ?? []).some((m) => m.includes("@")));
    const users = hasLegacyEmail ? (ctx?.users ?? (await loadAllUsers())) : (ctx?.users ?? []);
    const emailToId = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));

    store.clear();
    for (const w of rows) {
      const memberIds = new Set<string>();
      for (const entry of w.members ?? []) {
        if (!entry) continue;
        if (entry.includes("@")) {
          const id = emailToId.get(entry.toLowerCase());
          if (id) memberIds.add(id);
        } else {
          memberIds.add(entry);
        }
      }
      memberIds.add(w.ownerId);
      store.set(w.id, {
        id: w.id,
        name: w.name,
        plan: w.plan,
        ownerId: w.ownerId,
        brandColor: w.brandColor ?? "indigo",
        memberIds: [...memberIds],
        createdAt: w.createdAt.getTime(),
      });
    }
    return rows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateWorkspace error");
    throw err;
  }
}

/**
 * Hydrate WorkspaceMember authority rows into __KAI_WORKSPACE_MEMBER_STORE__
 * and sync each Workspace's derived `memberIds` mirror from them.
 *
 * Self-healing fallback: if a Workspace row has ZERO WorkspaceMember rows
 * (legacy bare row inserted outside migration/seed), synthesize records from
 * `ownerId` + `members` (userIds or legacy emails) with TeamMember / User role
 * and persist them back. Rows whose user is missing from User are kept only in
 * memory (DB FK to User forbids persisting them).
 */
export async function hydrateWorkspaceMembers(ctx?: HydrateUserContext): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  try {
    const collect = async <T>(
      fn: (args: Record<string, unknown>) => Promise<T[]>,
      where?: Record<string, unknown>
    ): Promise<T[]> => {
      const out: T[] = [];
      await fetchAllByKeyset(fn, { where, onBatch: (batch) => { out.push(...batch); } });
      return out;
    };
    const [memberRows, wsRows, users, teamMembers] = await Promise.all([
      collect(
        (args) => db.workspaceMember.findMany(args as Parameters<typeof db.workspaceMember.findMany>[0])
      ),
      collect(
        (args) => db.workspace.findMany(args as Parameters<typeof db.workspace.findMany>[0])
      ),
      ctx?.users ?? collect(
        (args) => db.user.findMany(args as Parameters<typeof db.user.findMany>[0])
      ),
      collect(
        (args) => db.teamMember.findMany(args as Parameters<typeof db.teamMember.findMany>[0]),
        { teamId: "team_default" }
      ),
    ]);
    const { replaceWorkspaceMembersLocal } = await import("@/lib/workspace/member-store");
    type Rec = {
      workspaceId: string;
      userId: string;
      role: Role;
      joinedAt: number;
    };
    const records: Rec[] = [];
    const indexByKey = new Map<string, number>();
    const recordKey = (wsId: string, userId: string) => `${wsId}\u0000${userId}`;
    const initialCounts = new Map<string, number>();
    for (const m of memberRows) {
      const rec = {
        workspaceId: m.workspaceId,
        userId: m.userId,
        role: String(m.role).toLowerCase() as Role,
        joinedAt: m.joinedAt.getTime(),
      };
      indexByKey.set(recordKey(rec.workspaceId, rec.userId), records.length);
      records.push(rec);
      initialCounts.set(m.workspaceId, (initialCounts.get(m.workspaceId) ?? 0) + 1);
    }

    const userById = new Map(users.map((u) => [u.id, u]));
    const emailToId = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));
    const tmRole = new Map(
      teamMembers.map((tm) => [tm.userId, String(tm.role).toLowerCase() as Role])
    );
    const fallbackRows: { workspaceId: string; userId: string; role: string; joinedAt: number }[] = [];
    const pushRecord = (r: Rec, persist: boolean) => {
      const k = recordKey(r.workspaceId, r.userId);
      const idx = indexByKey.get(k);
      if (idx !== undefined) records[idx] = r;
      else {
        indexByKey.set(k, records.length);
        records.push(r);
      }
      if (persist && userById.has(r.userId)) fallbackRows.push(r);
    };

    for (const w of wsRows) {
      const joinedAt = w.createdAt.getTime();
      if ((initialCounts.get(w.id) ?? 0) === 0) {
        const ids = new Set<string>();
        for (const entry of w.members ?? []) {
          if (!entry) continue;
          const id = entry.includes("@") ? emailToId.get(entry.toLowerCase()) : entry;
          if (id) ids.add(id);
        }
        ids.add(w.ownerId);
        for (const userId of ids) {
          const role: Role =
            userId === w.ownerId
              ? "owner"
              : tmRole.get(userId) ??
                (userById.get(userId)?.role
                  ? (String(userById.get(userId)!.role).toLowerCase() as Role)
                  : "viewer");
          pushRecord({ workspaceId: w.id, userId, role, joinedAt }, true);
        }
      }
      // Workspace owner is implicitly OWNER regardless of stored row.
      pushRecord({ workspaceId: w.id, userId: w.ownerId, role: "owner", joinedAt }, true);
    }

    replaceWorkspaceMembersLocal(records);
    if (fallbackRows.length > 0) {
      await persistWorkspaceMembers(fallbackRows);
    }

    const wsSlot = getGlobalSlot<Map<string, { memberIds: string[] }>>("__KAI_WORKSPACE_STORE__");
    if (wsSlot) {
      const membersByWs = new Map<string, Set<string>>();
      for (const r of records) {
        let set = membersByWs.get(r.workspaceId);
        if (!set) {
          set = new Set();
          membersByWs.set(r.workspaceId, set);
        }
        set.add(r.userId);
      }
      for (const w of wsRows) {
        const ws = wsSlot.get(w.id);
        if (ws) {
          ws.memberIds = [...new Set([w.ownerId, ...(membersByWs.get(w.id) ?? [])])];
        }
      }
    }
    return records.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateWorkspaceMembers error");
    throw err;
  }
}
