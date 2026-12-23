// External model-config persistence (API keys encrypted at rest).
// Domain persistence implementation; re-exported by ../persist.ts.

import { getDb, isDbEnabled } from "../prisma";
import { encryptToString } from "@/lib/crypto";
import { log } from "@/lib/observability/log";

/** Persist a model config to DB. */
export async function persistModelConfig(config: {
  id: string;
  userId: string;
  name: string;
  provider: string;
  providerName: string;
  apiKey: string;
  baseUrl: string;
  chatModel: string;
  embeddingModel: string;
  enabled: boolean;
  isDefault: boolean;
  lastTestedAt: number | null;
  lastTestOk: boolean | null;
  createdAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      name: config.name,
      provider: config.provider,
      providerName: config.providerName,
      // Never store provider API keys in plaintext - encrypt at rest.
      // hydrateModelConfigs() decrypts on load (legacy plaintext rows pass
      // through decryptFromString's plaintext fallback).
      apiKey: encryptToString(config.apiKey),
      baseUrl: config.baseUrl,
      chatModel: config.chatModel,
      embeddingModel: config.embeddingModel,
      enabled: config.enabled,
      isDefault: config.isDefault,
      lastTestedAt: config.lastTestedAt ? new Date(config.lastTestedAt) : null,
      lastTestOk: config.lastTestOk,
    };
    await db.modelConfig.upsert({
        where: { id: config.id },
        update: data,
        create: { id: config.id, userId: config.userId, ...data, createdAt: new Date(config.createdAt) },
      });
  } catch (err) {
    log.error({ err }, "[db] persistModelConfig error");
  }
}

/** Delete a model config row (false on failure; P2025 = success). */
export async function deleteModelConfigFromDb(id: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.modelConfig.delete({ where: { id } });
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2025") return true;
    log.error({ err }, "[db] deleteModelConfigFromDb error");
    return false;
  }
}
