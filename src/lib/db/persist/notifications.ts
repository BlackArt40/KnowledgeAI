// Notification + per-user preference persistence.
// Domain persistence implementation; re-exported by ../persist.ts.

import { getDb, isDbEnabled } from "../prisma";
import { bestEffort } from "./core";
import { log } from "@/lib/observability/log";

/** Persist (upsert) a notification. */
export async function persistNotification(notif: {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  read: boolean;
  createdAt: number;
  link?: string;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    // upsert: marking read / retries reuse the same id (create() would throw
    // on a duplicate and the notification would never be persisted).
    await db.notification.upsert({
        where: { id: notif.id },
        update: {
          read: notif.read,
          title: notif.title,
          body: notif.body,
          link: notif.link ?? null,
        },
        create: {
          id: notif.id,
          userId: notif.userId,
          type: notif.type,
          title: notif.title,
          body: notif.body,
          read: notif.read,
          link: notif.link ?? null,
          createdAt: new Date(notif.createdAt),
        },
      }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] persistNotification error");
  }
}

/** Persist per-user notification preferences. */
export async function persistNotificationPrefs(
  userId: string,
  prefs: {
    emailDigest: boolean;
    kbReady: boolean;
    agentDone: boolean;
    securityAlert: boolean;
    teamActivity: boolean;
  }
): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.notificationPrefs.upsert({
        where: { userId },
        update: prefs,
        create: { userId, ...prefs },
      }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] persistNotificationPrefs error");
  }
}

/** Delete a notification row (false on failure). */
export async function deleteNotificationFromDb(id: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.notification.deleteMany({ where: { id } });
    return true;
  } catch (err) {
    log.error({ err }, "[db] deleteNotificationFromDb error");
    return false;
  }
}
