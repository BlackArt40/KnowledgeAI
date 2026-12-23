// Bot integration binding persistence.
// Domain persistence implementation; re-exported by ../persist.ts.

import { getDb, isDbEnabled } from "../prisma";
import { log } from "@/lib/observability/log";

/** Persist (upsert) a bot integration binding. */
export async function persistBotIntegration(bot: {
  id: string;
  userId: string;
  workspaceId: string;
  name: string;
  platform: string;
  kbId: string;
  kbName?: string;
  tokenHash: string;
  active: boolean;
  calls: number;
  createdAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      userId: bot.userId,
      workspaceId: bot.workspaceId,
      name: bot.name,
      platform: bot.platform,
      kbId: bot.kbId,
      kbName: bot.kbName ?? "",
      tokenHash: bot.tokenHash,
      active: bot.active,
      calls: bot.calls,
    };
    await db.botIntegration.upsert({
      where: { id: bot.id },
      update: data,
      create: { id: bot.id, createdAt: new Date(bot.createdAt), ...data },
    });
  } catch (err) {
    log.error({ err }, "[db] persistBotIntegration error");
  }
}

/** Delete a bot integration row (false on failure; P2025 = success). */
export async function deleteBotIntegrationFromDb(id: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.botIntegration.delete({ where: { id } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteBotIntegrationFromDb error");
    return false;
  }
}
