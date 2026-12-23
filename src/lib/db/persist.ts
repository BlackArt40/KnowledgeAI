// Persistence barrel: domain implementations live in ./persist/*.
// `deleteUserFromDb` stays here because it spans every domain.
import { getDb, isDbEnabled } from "./prisma";
import { log } from "@/lib/observability/log";

export * from "./persist/identity";
export * from "./persist/kb";
export * from "./persist/agent";
export * from "./persist/apikey";
export * from "./persist/chat";
export * from "./persist/billing";
export * from "./persist/team";
export * from "./persist/workspace";
export * from "./persist/config";
export * from "./persist/webhooks";
export * from "./persist/bots";
export * from "./persist/kg";
export * from "./persist/notifications";
export * from "./persist/models";

export async function deleteUserFromDb(userId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    // Every table below stores a plain `userId` column without a FK to User,
    // so they must be cleared explicitly (FK-backed tables cascade).
    await Promise.all([
      db.notification.deleteMany({ where: { userId } }),
      db.notificationPrefs.deleteMany({ where: { userId } }),
      db.modelConfig.deleteMany({ where: { userId } }),
      db.webhookSubscription.deleteMany({ where: { userId } }),
      db.botIntegration.deleteMany({ where: { userId } }),
      db.subscription.deleteMany({ where: { userId } }),
      db.invoice.deleteMany({ where: { userId } }),
      db.order.deleteMany({ where: { userId } }),
      db.conversation.deleteMany({ where: { userId } }),
      db.agentTask.deleteMany({ where: { userId } }),
    ]);
    await db.user.delete({ where: { id: userId } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteUserFromDb error");
    return false;
  }
}
