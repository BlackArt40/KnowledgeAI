// System config persistence (SystemConfig is a singleton row, id=1).
// Domain persistence implementation; re-exported by ../persist.ts.

import { getDb, isDbEnabled } from "../prisma";
import { log } from "@/lib/observability/log";

/** Persist the singleton SystemConfig row (id=1). */
export async function persistSystemConfig(config: {
  defaultModel: string;
  embeddingModel: string;
  rateLimitPerMin: number;
  maxUploadMb: number;
  maintenanceMode: boolean;
  allowSignup: boolean;
  required2FARoles: string[];
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      id: 1,
      defaultModel: config.defaultModel,
      embeddingModel: config.embeddingModel,
      rateLimitPerMin: config.rateLimitPerMin,
      maxUploadMb: config.maxUploadMb,
      maintenanceMode: config.maintenanceMode,
      allowSignup: config.allowSignup,
      required2FARoles: config.required2FARoles,
    };
    const existing = await db.systemConfig.findUnique({ where: { id: 1 } });
    if (existing) {
      await db.systemConfig.update({ where: { id: 1 }, data });
    } else {
      await db.systemConfig.create({ data });
    }
  } catch (err) {
    log.error({ err }, "[db] persistSystemConfig error");
  }
}
