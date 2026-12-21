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
import { getGlobalSlot } from "../global-slot";
import { log } from "@/lib/obs/log";


// P1-9: coalesce concurrent first-request calls (the proxy fires
// ensureHydrated() fire-and-forget on every request) into a single in-flight
// hydration promise - the old code ran hydrateFromDb() N times in parallel,
// duplicating rows in the in-memory stores. Reset on settle so a FAILED
// hydration (see P1-10) retries on the next request.

/** Whether hydration has been completed. */
export async function hydrateWebhookSubscriptions(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<{ subs: Map<string, unknown>; deliveries: unknown[] }>("__KAI_WEBHOOK_STORE__");
  if (!store) return 0;
  try {
    const rows = await db.webhookSubscription.findMany({});
    const subs = store.subs;
    for (const r of rows) {
      const existing = subs.get(r.id) as
        | { lastDeliveryAt?: number | null; failures?: number; lastError?: string | null }
        | undefined;
      subs.set(r.id, {
        id: r.id,
        userId: r.userId,
        workspaceId: r.workspaceId,
        name: r.name,
        url: r.url,
        secret: r.secret,
        events: r.events,
        active: r.active,
        createdAt: r.createdAt.getTime(),
        lastDeliveryAt: existing?.lastDeliveryAt ?? (r.lastDeliveryAt ? r.lastDeliveryAt.getTime() : null),
        failures: existing?.failures ?? r.failures,
        lastError: existing?.lastError ?? r.lastError,
      });
    }
    return rows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateWebhookSubscriptions error");
    throw err;
  }
}

// ── Admin SystemConfig hydration ─────────────────────────────────────────

export async function hydrateSystemConfig(): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const store = getGlobalSlot<{ config: Record<string, unknown> }>("__KAI_ADMIN_STORE__");
  if (!store) return false;
  try {
    const row = await db.systemConfig.findUnique({ where: { id: 1 } });
    if (!row) return false;
    store.config = {
      defaultModel: row.defaultModel,
      embeddingModel: row.embeddingModel,
      rateLimitPerMin: row.rateLimitPerMin,
      maxUploadMb: row.maxUploadMb,
      maintenanceMode: row.maintenanceMode,
      allowSignup: row.allowSignup,
      required2FARoles: row.required2FARoles ?? [],
    };
    return true;
  } catch (err) {
    log.error({ err }, "[db] hydrateSystemConfig error");
    // P1-10: propagate - a transient failure must retry on the next request.
    throw err;
  }
}

// ── P7-2: Bot integration hydration ───────────────────────────────────────

/**
 * Merge DB bot rows into __KAI_BOT_STORE__ so bindings survive restarts.
 * The plaintext token is intentionally not stored anywhere - only the hash,
 * so hydrated bindings can verify callbacks but cannot re-reveal the token.
 */

export async function hydrateBotIntegrations(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<{ bots: Map<string, unknown>; plaintextTokens: Map<string, string> }>("__KAI_BOT_STORE__");
  if (!store) return 0;
  try {
    const rows = await db.botIntegration.findMany({});
    const bots = store.bots;
    for (const r of rows) {
      const existing = bots.get(r.id) as { calls?: number } | undefined;
      bots.set(r.id, {
        id: r.id,
        userId: r.userId,
        workspaceId: r.workspaceId,
        name: r.name,
        platform: r.platform,
        kbId: r.kbId,
        kbName: r.kbName,
        tokenHash: r.tokenHash,
        active: r.active,
        calls: existing?.calls ?? r.calls,
        createdAt: r.createdAt.getTime(),
      });
    }
    return rows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateBotIntegrations error");
    throw err;
  }
}

// ── P7-3: Knowledge-graph hydration ───────────────────────────────────────

/**
 * Merge DB graph rows into __KAI_GRAPH_STORE__ so extracted entities and
 * relations survive restarts. Per-doc contribution maps are memory-only
 * (rebuilt on the next re-index), so hydrate only fills entities/relations
 * and the label index.
 */

interface GraphStoreSlot {
  entities: Map<string, unknown>;
  relations: Map<string, unknown>;
  labelIndex: Map<string, string>;
  docGraphs: Map<string, unknown>;
}

export async function hydrateKnowledgeGraph(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<GraphStoreSlot>("__KAI_GRAPH_STORE__");
  if (!store) return 0;
  try {
    const entityRows = await db.knowledgeEntity.findMany({});
    const relationRows = await db.knowledgeRelation.findMany({});
    for (const r of entityRows) {
      const existing = store.entities.get(r.id) as
        | { mentions?: number; docIds?: string[] } | undefined;
      store.entities.set(r.id, {
        id: r.id,
        kbId: r.kbId,
        label: r.label,
        type: r.type,
        mentions: existing?.mentions ?? r.mentions,
        docIds: existing?.docIds ?? r.docIds,
        createdAt: r.createdAt.getTime(),
      });
      store.labelIndex.set(`${r.kbId}:${r.label}`, r.id);
    }
    for (const r of relationRows) {
      const existing = store.relations.get(r.id) as
        | { weight?: number; docIds?: string[] } | undefined;
      store.relations.set(r.id, {
        id: r.id,
        kbId: r.kbId,
        source: r.source,
        target: r.target,
        type: r.type,
        weight: existing?.weight ?? r.weight,
        docIds: existing?.docIds ?? r.docIds,
        createdAt: r.createdAt.getTime(),
      });
    }
    return entityRows.length + relationRows.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateKnowledgeGraph error");
    throw err;
  }
}

/** Hydrate API keys from DB (secrets stay encrypted at rest - decrypt here). */

export async function hydrateApiKeys(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<{ keys: Array<Record<string, unknown>> }>("__KAI_APIKEY_STORE__");
  if (!store) return 0;
  try {
    const rows = await db.apiKey.findMany({ orderBy: { createdAt: "desc" } });
    // P1-3 拆环：动态 import 领域 store（db 不再静态依赖领域 store）。
    const { mergeApiKeyRow } = await import("@/lib/apikeys/store");
    for (const r of rows) mergeApiKeyRow(r);
    return store.keys.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateApiKeys error");
    throw err;
  }
}

/** Hydrate subscriptions / invoices / orders so billing pages show history
 *  after restart. (Workspace usage is hydrated by hydrateUsage below.) */
