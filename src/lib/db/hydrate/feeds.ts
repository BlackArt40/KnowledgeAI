// ---------------------------------------------------------------------------
// Hydration - loads data from PostgreSQL into in-memory stores on startup.
//
// This enables a "write-through cache" pattern:
//   - On boot: hydrate memory stores from DB (data survives restarts)
//   - On write: persist mutations to DB (see persist.ts)
//   - On read: always use fast in-memory stores (no async needed)
//
// When DB is not configured, hydration is a no-op (stores use seed data).
// ---------------------------------------------------------------------------

import { getDb } from "../prisma";
import { getGlobalSlot, setGlobalSlot } from "../global-slot";
import { mapModelConfigRow } from "../model-config-row";
import type { UsagePoint } from "@kai/shared/billing/types";
import { log } from "@/lib/observability/log";
import { fetchAllByKeyset, hydrateBatchSize } from "./paginate";
import { getAuthSecret } from "@/lib/secrets";
import { getMasterKeyring } from "@/lib/keyring";
import { parseV2Hash, setAuditWindowAnchor, verifyAuditEntryMac } from "@/lib/audit-chain";


// Coalesce concurrent first-request calls (the proxy fires
// ensureHydrated() fire-and-forget on every request) into a single in-flight
// hydration promise - the old code ran hydrateFromDb() N times in parallel,
// duplicating rows in the in-memory stores. Reset on settle so a failed
// hydration retries on the next request.

/** Whether hydration has been completed. */
export async function hydrateConversations(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  try {
    // Keyset-paginate conversation rows, then keep the 500 most recently
    // updated (preserving the previous `take: 500, orderBy: updatedAt desc`
    // in-memory contract without unbounded single-shot queries).
    const allConvs: Awaited<ReturnType<typeof db.conversation.findMany>> = [];
    await fetchAllByKeyset(
      (args) => db.conversation.findMany(args as Parameters<typeof db.conversation.findMany>[0]),
      {
        batchSize: hydrateBatchSize(),
        onBatch: (rows) => {
          allConvs.push(...rows);
        },
      }
    );
    const convs = allConvs
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, 500);
    const store = getGlobalSlot<{ conversations: Map<string, unknown> }>("__KAI_CHAT_STORE__");
    if (!store) return 0;

    // Eliminate per-conversation message N+1: batch `conversationId IN (...)`
    // (50 conversations per query chunk), keyset-paginated on message `id`.
    type MsgRow = Awaited<ReturnType<typeof db.message.findMany>>[number];
    const msgsByConv = new Map<string, MsgRow[]>();
    const convIds = convs.map((c) => c.id);
    for (let i = 0; i < convIds.length; i += 50) {
      const idChunk = convIds.slice(i, i + 50);
      await fetchAllByKeyset(
        (args) => db.message.findMany(args as Parameters<typeof db.message.findMany>[0]),
        {
          where: { conversationId: { in: idChunk } },
          onBatch: (rows) => {
            for (const m of rows) {
              const list = msgsByConv.get(m.conversationId) ?? [];
              list.push(m);
              msgsByConv.set(m.conversationId, list);
            }
          },
        }
      );
    }

    for (const c of convs) {
      const msgs = (msgsByConv.get(c.id) ?? []).sort(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
      );
      store.conversations.set(c.id, {
        id: c.id,
        kbId: c.kbId,
        title: c.title,
        userId: c.userId,
        createdAt: c.createdAt.getTime(),
        updatedAt: c.updatedAt.getTime(),
        // Hydrate the persisted fields (shared/workspaceId
        // used to be memory-only and were lost on restart) + archived/tags.
        shared: c.shared ?? undefined,
        workspaceId: c.workspaceId ?? "ws_default",
        archived: c.archived ?? undefined,
        tags: c.tags ?? undefined,
        messages: msgs.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          citations: m.citations,
          createdAt: m.createdAt.getTime(),
          feedback: m.feedback ?? undefined,
          feedbackNote: m.feedbackNote ?? undefined,
          feedbackAt: m.feedbackAt ? m.feedbackAt.getTime() : undefined,
        })),
      });
    }
    return convs.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateConversations error");
    throw err;
  }
}

/** Hydrate model configs from DB. The store is Map<userId, Map<id, ModelConfig>>. */

export async function hydrateModelConfigs(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  try {
    const configs = await db.modelConfig.findMany({});
    const store = getGlobalSlot<Map<string, Map<string, unknown>>>("__KAI_MODEL_STORE__");
    if (!store) return 0;
    let count = 0;
    for (const c of configs) {
      let inner = store.get(c.userId);
      if (!inner) {
        inner = new Map();
        store.set(c.userId, inner);
      }
      inner.set(c.id, mapModelConfigRow(c));
      count++;
    }
    return count;
  } catch (err) {
    log.error({ err }, "[db] hydrateModelConfigs error");
    throw err;
  }
}

/** Hydrate the security audit trail (newest first, capped at AUDIT_MAX_ENTRIES). */

export async function hydrateAudit(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const parsedMax = parseInt(process.env.AUDIT_MAX_ENTRIES || "2000", 10);
  const maxEntries = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 2000;
  try {
    // Fetch one extra row to tell whether DB holds more history beyond the
    // in-memory cap. Without this cap a restart would load an unbounded table
    // (and exceed the recordAudit() window).
    const rows = await db.securityAudit.findMany({
      orderBy: { createdAt: "desc" },
      take: maxEntries + 1,
    });
    const keyring = getMasterKeyring(getAuthSecret("knowledgeai-dev-secret-change-me"));
    const allEvents = rows.map((r) => {
      const parsed = parseV2Hash(r.hash);
      return {
        id: r.id,
        actorId: r.actorId,
        actor: r.actor,
        action: r.action,
        target: r.target,
        detail: r.detail,
        ip: r.ip,
        prevHash: r.prevHash,
        hash: r.hash,
        createdAt: r.createdAt.getTime(),
        ...(parsed ? { v: 2, seq: parsed.seq, kid: parsed.kid } : {}),
      };
    });
    // Pure v2 chains carry a monotonic seq: order by seq desc so identical-ms
    // createdAt values can never scramble chain adjacency. Legacy/mixed rows
    // keep the DB createdAt order.
    if (allEvents.length > 0 && allEvents.every((e) => typeof e.seq === "number")) {
      allEvents.sort((a, b) => b.seq! - a.seq!);
    }
    const truncated = rows.length > maxEntries;
    const events = truncated ? allEvents.slice(0, maxEntries) : allEvents;
    // Rebuild the truncation anchor from DB on every hydration (clearing stale
    // anchors). When capped, the extra (maxEntries+1)-th row is a boundary
    // witness: the oldest retained row must link directly to it (prevHash,
    // plus seq-1 for v2) and the witness HMAC must be authentic. A row deleted
    // at the window's tail edge in DB breaks this adjacency, leaving NO valid
    // anchor so verifyAuditChain() reports valid:false instead of trusting
    // the `truncated` flag blindly.
    if (truncated && events.length > 0) {
      const tail = events[events.length - 1];
      const witness = allEvents[maxEntries];
      const linkOk =
        !!witness &&
        tail.prevHash === witness.hash &&
        verifyAuditEntryMac(witness, keyring) &&
        (tail.seq === undefined || witness.seq === undefined || tail.seq === witness.seq + 1);
      setAuditWindowAnchor(
        linkOk
          ? {
              tailHash: tail.hash,
              tailPrevHash: tail.prevHash,
              tailSeq: tail.seq,
              headHash: events[0].hash,
              headSeq: events[0].seq,
            }
          : null
      );
    } else if (events.length > 0) {
      const tail = events[events.length - 1];
      setAuditWindowAnchor({
        tailHash: tail.hash,
        tailPrevHash: tail.prevHash,
        tailSeq: tail.seq,
        headHash: events[0].hash,
        headSeq: events[0].seq,
      });
    } else {
      setAuditWindowAnchor(null);
    }
    setGlobalSlot("__KAI_AUDIT_TRUNCATED__", truncated);
    // Seed the audit store directly (globalThis pattern, same as the other
    // hydrators) - this keeps db/ free of store-module imports. Chain
    // integrity is verified per-query by GET /api/admin/audit.
    setAuditStore(events);
    return events.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateAudit error");
    throw err;
  }
}

function setAuditStore(events: unknown[]): void {
  setGlobalSlot("__KAI_AUDIT_STORE__", events);
}

/** Hydrate notifications from DB. */

export async function hydrateNotifications(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  try {
    const notifs = await db.notification.findMany({
      orderBy: { createdAt: "desc" },
      take: 1000,
    });
    const prefs = await db.notificationPrefs.findMany({});
    const store = getGlobalSlot<{
      notificationsByUser: Map<string, unknown[]>;
      prefsByUser?: Map<string, unknown>;
    }>("__KAI_NOTIF_STORE__");
    if (!store) return 0;
    let count = 0;
    for (const n of notifs) {
      const list = store.notificationsByUser.get(n.userId) ?? [];
      list.push({
        id: n.id,
        type: n.type,
        title: n.title,
        body: n.body,
        read: n.read,
        createdAt: n.createdAt.getTime(),
        link: n.link ?? undefined,
      });
      store.notificationsByUser.set(n.userId, list);
      count++;
    }
    if (!store.prefsByUser) store.prefsByUser = new Map();
    for (const p of prefs) {
      store.prefsByUser.set(p.userId, {
        emailDigest: p.emailDigest,
        kbReady: p.kbReady,
        agentDone: p.agentDone,
        securityAlert: p.securityAlert,
        // Rows created before the team-activity channel existed default to on.
        teamActivity: p.teamActivity ?? true,
      });
    }
    // Keep the same 50-item cap as notify() so memory doesn't grow beyond the
    // in-process contract (DB retains the full history).
    for (const list of store.notificationsByUser.values()) {
      (list as { createdAt: number }[]).sort((a, b) => b.createdAt - a.createdAt).splice(50);
    }
    // 拆环：动态 import 领域 store（db 不再静态依赖领域 store，见 hydrate.ts）。
    const { markNotificationsHydrated } = await import("@/lib/notifications/store");
    markNotificationsHydrated();
    return count;
  } catch (err) {
    log.error({ err }, "[db] hydrateNotifications error");
    throw err;
  }
}

/** Hydrate current-month workspace usage from UsageDaily (quota source). */

export async function hydrateUsage(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
  try {
    // 拆环：动态 import 领域 store（db 不再静态依赖领域 store）。
    const { hydrateUserUsage, hydrateWorkspaceUsage } = await import("@/lib/usage/store");
    const rows = await db.usageDaily.findMany({ where: { day: { gte: monthStart } } });
    const totals = new Map<string, { qa: number; agent: number }>();
    for (const r of rows) {
      const t = totals.get(r.workspaceId) ?? { qa: 0, agent: 0 };
      t.qa += Number(r.qaCount);
      t.agent += Number(r.agentCount);
      totals.set(r.workspaceId, t);
    }
    for (const [workspaceId, t] of totals) {
      hydrateWorkspaceUsage(workspaceId, t.qa, t.agent);
    }

    // Per-user counters + 14-day trend. Query from the earlier of the month
    // start and the 14-day window so early-month rows aren't dropped.
    const trendStart = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - 13));
    const userQueryStart = new Date(Math.min(monthStart.getTime(), trendStart.getTime()));
    const userRows = await db.userUsageDaily.findMany({ where: { day: { gte: userQueryStart } } });
    type DayCounts = { qa: number; api: number; agent: number };
    const userAgg = new Map<string, {
      qa: number; api: number; agent: number;
      days: Map<string, DayCounts>;
    }>();
    for (const r of userRows) {
      const key = r.day.toISOString().slice(0, 10);
      const agg = userAgg.get(r.userId) ?? { qa: 0, api: 0, agent: 0, days: new Map() };
      const day = agg.days.get(key) ?? { qa: 0, api: 0, agent: 0 };
      day.qa += Number(r.qaCount);
      day.api += Number(r.apiCount);
      day.agent += Number(r.agentCount);
      agg.days.set(key, day);
      if (r.day >= monthStart) {
        agg.qa += Number(r.qaCount);
        agg.api += Number(r.apiCount);
        agg.agent += Number(r.agentCount);
      }
      userAgg.set(r.userId, agg);
    }
    for (const [userId, agg] of userAgg) {
      const trend: UsagePoint[] = [];
      for (let i = 13; i >= 0; i--) {
        const day = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - i));
        const rec = agg.days.get(day.toISOString().slice(0, 10)) ?? { qa: 0, api: 0, agent: 0 };
        trend.push({
          date: `${day.getUTCMonth() + 1}/${day.getUTCDate()}`,
          qa: rec.qa,
          api: rec.api,
          agent: rec.agent,
        });
      }
      hydrateUserUsage(userId, { qa: agg.qa, api: agg.api, agent: agg.agent }, trend);
    }
    return rows.length + userRows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateUsage error");
    throw err;
  }
}

// ── Team hydration (team info + members + audit + kbAccess) ──────────────
