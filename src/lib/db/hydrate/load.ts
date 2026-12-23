// ---------------------------------------------------------------------------
// Single-entity reload from PostgreSQL ("load", NOT boot bootstrap).
//
// Three loading concepts in this folder:
//   - hydrateFromDb() / ensureHydrated()  (./hydrate.ts)     boot: bulk load
//   - load*FromDb()                       (this file)        cross-process stale
//                                                            read fallback
//   - refreshDocsWithBackoff()            (./refresh.ts)    poll-time reload of
//                                                            in-flight docs
//
// When DB is not configured, all are no-ops and stores use seed data.
// ---------------------------------------------------------------------------

import { getDb } from "../prisma";
import { getGlobalSlot } from "../global-slot";
import { hydrateKb, hydrateDoc, hydrateTask } from "./identity";

import { log } from "@/lib/observability/log";
import { recordStaleRead } from "@/lib/observability/metrics";


export async function loadDocFromDb(docId: string): Promise<boolean> {
  const startedAt = Date.now();
  const db = await getDb();
  if (!db) return false;
  let found = false;
  try {
    const row = await db.kbDocument.findUnique({ where: { id: docId } });
    if (!row) return false;
    hydrateDoc(row);
    // The processing pipeline resolves the owning KB from the store too.
    const kbRow = await db.knowledgeBase.findUnique({ where: { id: row.kbId } });
    if (kbRow) hydrateKb(kbRow);
    found = true;
    return true;
  } catch (err) {
    log.warn({ err }, "[db] loadDocFromDb failed");
    return false;
  } finally {
    recordStaleRead("doc", Date.now() - startedAt, found);
  }
}


export async function loadTaskFromDb(taskId: string): Promise<boolean> {
  const startedAt = Date.now();
  const db = await getDb();
  if (!db) return false;
  let found = false;
  try {
    const row = await db.agentTask.findUnique({ where: { id: taskId } });
    if (!row) return false;
    hydrateTask(row);
    // runTask resolves the KB from the store for RAG retrieval.
    if (row.kbId) {
      const kbRow = await db.knowledgeBase.findUnique({ where: { id: row.kbId } });
      if (kbRow) hydrateKb(kbRow);
    }
    found = true;
    return true;
  } catch (err) {
    log.warn({ err }, "[db] loadTaskFromDb failed");
    return false;
  } finally {
    recordStaleRead("task", Date.now() - startedAt, found);
  }
}


export async function loadOrderFromDb(orderId: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  try {
    const row = await db.order.findUnique({ where: { id: orderId } });
    if (!row) return false;
    const store = getGlobalSlot<{ orders: Map<string, unknown> }>("__KAI_BILLING_STORE__");
    if (!store) return false;
    store.orders.set(row.id, {
      id: row.id,
      userId: row.userId,
      plan: row.plan,
      amount: row.amount,
      method: row.method,
      status: row.status,
      createdAt: row.createdAt.getTime(),
    });
    return true;
  } catch (err) {
    log.warn({ err }, "[db] loadOrderFromDb failed");
    return false;
  }
}


export async function loadWebhookFromDb(subscriptionId: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  try {
    const row = await db.webhookSubscription.findUnique({ where: { id: subscriptionId } });
    if (!row) return false;
    const store = getGlobalSlot<{ subs: Map<string, unknown> }>("__KAI_WEBHOOK_STORE__");
    if (!store) return false;
    store.subs.set(subscriptionId, {
      id: row.id,
      userId: row.userId,
      workspaceId: row.workspaceId,
      name: row.name,
      url: row.url,
      secret: row.secret,
      events: row.events,
      active: row.active,
      createdAt: row.createdAt.getTime(),
      lastDeliveryAt: row.lastDeliveryAt ? row.lastDeliveryAt.getTime() : null,
      failures: row.failures,
      lastError: row.lastError,
    });
    return true;
  } catch (err) {
    log.warn({ err }, "[db] loadWebhookFromDb failed");
    return false;
  }
}

// ── Pending invite seat reservations (2026-11) ────────────────────────────
// Invitations are stateless tokens; the seat budget is durable so a restart
// cannot resurrect capacity that is already spoken for.
