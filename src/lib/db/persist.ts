// Persistence barrel: domain implementations live in ./persist/*.
// `deleteUserFromDb` stays here because it spans every domain.
import { getDb, isDbEnabled } from "./prisma";
import { log } from "@/lib/obs/log";

export * from "./persist/identity";
export * from "./persist/content";
export * from "./persist/billing-team";
export * from "./persist/integrations";

export async function deleteUserFromDb(userId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    const tables = [
      "notification",
      "notificationPrefs",
      "modelConfig",
      "webhookSubscription",
      "botIntegration",
      "subscription",
      "invoice",
      "order",
      "conversation",
      "agentTask",
    ];
    const d = db as unknown as Record<string, {
      deleteMany?: (o: unknown) => Promise<unknown>;
    }>;
    await Promise.all(
      tables.map((name) => {
        const p = d[name]?.deleteMany?.({ where: { userId } });
        return p ?? Promise.resolve();
      })
    );
    await db.user.delete({ where: { id: userId } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteUserFromDb error");
    return false;
  }
}

/** Persist a KB create/update to DB. */
