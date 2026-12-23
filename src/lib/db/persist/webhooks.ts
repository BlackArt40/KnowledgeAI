// Webhook subscription persistence.
// Domain persistence implementation; re-exported by ../persist.ts.

import { getDb, isDbEnabled } from "../prisma";
import { log } from "@/lib/observability/log";

/** Persist (upsert) a webhook subscription. */
export async function persistWebhookSubscription(sub: {
  id: string;
  userId: string;
  workspaceId: string;
  name: string;
  url: string;
  secret: string;
  events: string[];
  active: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  failures: number;
  lastError: string | null;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      userId: sub.userId,
      workspaceId: sub.workspaceId,
      name: sub.name,
      url: sub.url,
      secret: sub.secret,
      events: sub.events,
      active: sub.active,
      lastDeliveryAt: sub.lastDeliveryAt ? new Date(sub.lastDeliveryAt) : null,
      failures: sub.failures,
      lastError: sub.lastError,
    };
    await db.webhookSubscription.upsert({
      where: { id: sub.id },
      update: data,
      create: { id: sub.id, createdAt: new Date(sub.createdAt), ...data },
    });
  } catch (err) {
    log.error({ err }, "[db] persistWebhookSubscription error");
  }
}

/** Delete a webhook subscription row (false on failure; P2025 = success). */
export async function deleteWebhookSubscriptionFromDb(id: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.webhookSubscription.delete({ where: { id } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteWebhookSubscriptionFromDb error");
    return false;
  }
}
