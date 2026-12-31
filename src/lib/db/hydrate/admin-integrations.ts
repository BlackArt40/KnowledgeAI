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
import { log } from "@/lib/observability/log";
import { fetchAllByKeyset } from "./paginate";


// Coalesce concurrent first-request calls (the proxy fires
// ensureHydrated() fire-and-forget on every request) into a single in-flight
// hydration promise - the old code ran hydrateFromDb() N times in parallel,
// duplicating rows in the in-memory stores. Reset on settle so a failed
// hydration retries on the next request.

/** Whether hydration has been completed. */
export async function hydrateWebhookSubscriptions(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const store = getGlobalSlot<{ subs: Map<string, unknown>; deliveries: unknown[] }>("__KAI_WEBHOOK_STORE__");
  if (!store) return 0;
  try {
    const subs = store.subs;
    return fetchAllByKeyset(
      (args) => db.webhookSubscription.findMany(args as Parameters<typeof db.webhookSubscription.findMany>[0]),
      {
        onBatch: (rows) => {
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
        },
      }
    );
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
    // Propagate - a transient failure must retry on the next request.
    throw err;
  }
}

// ── Knowledge-graph hydration ───────────────────────────────────────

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
    const entitiesCount = await fetchAllByKeyset(
      (args) => db.knowledgeEntity.findMany(args as Parameters<typeof db.knowledgeEntity.findMany>[0]),
      {
        onBatch: (rows) => {
          for (const r of rows) {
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
        },
      }
    );
    const relationsCount = await fetchAllByKeyset(
      (args) => db.knowledgeRelation.findMany(args as Parameters<typeof db.knowledgeRelation.findMany>[0]),
      {
        onBatch: (rows) => {
          for (const r of rows) {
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
        },
      }
    );
    return entitiesCount + relationsCount;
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
    // 拆环：动态 import 领域 store（db 不再静态依赖领域 store）。
    const { mergeApiKeyRow } = await import("@/lib/api-keys/store");
    await fetchAllByKeyset(
      (args) => db.apiKey.findMany(args as Parameters<typeof db.apiKey.findMany>[0]),
      {
        onBatch: (rows) => {
          // Preserve newest-first iteration of mergeApiKeyRow within/across pages.
          for (const r of [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
            mergeApiKeyRow(r);
          }
        },
      }
    );
    return store.keys.length;
  } catch (err) {
    log.error({ err }, "[db] hydrateApiKeys error");
    throw err;
  }
}

/** Hydrate subscriptions / invoices / orders so billing pages show history
 *  after restart. (Workspace usage is hydrated by hydrateUsage below.) */
