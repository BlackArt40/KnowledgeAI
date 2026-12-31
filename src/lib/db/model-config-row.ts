// Shared mapping from a Prisma ModelConfig row to the in-memory ModelConfig.
// Used by boot hydration (db/hydrate/feeds.ts) and the per-user DB refresh in
// domain models/store.ts so both paths decrypt keys and convert timestamps identically.

import { decryptFromString } from "@/lib/crypto";
import type { ModelConfig, ProviderId } from "@/lib/models/types";

export interface ModelConfigRow {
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
  lastTestedAt: Date | null;
  lastTestOk: boolean | null;
  createdAt: Date;
}

export function mapModelConfigRow(c: ModelConfigRow): ModelConfig {
  return {
    id: c.id,
    userId: c.userId,
    name: c.name,
    provider: c.provider as ProviderId,
    providerName: c.providerName,
    // Keys are encrypted at rest by persistModelConfig; legacy plaintext
    // rows pass through decryptFromString's fallback unchanged.
    apiKey: decryptFromString(c.apiKey),
    baseUrl: c.baseUrl,
    chatModel: c.chatModel,
    embeddingModel: c.embeddingModel,
    enabled: c.enabled,
    isDefault: c.isDefault,
    lastTestedAt: c.lastTestedAt?.getTime() ?? null,
    lastTestOk: c.lastTestOk,
    createdAt: c.createdAt.getTime(),
  };
}
