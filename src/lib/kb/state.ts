// ---------------------------------------------------------------------------
// In-memory KB store state (split).
//
// Structured to be swapped for PostgreSQL/Prisma + pgvector; persisted on
// GlobalThis so dev HMR keeps a single instance. legacy field backfills
// (ownerId/version workspaceId) live in
// `@/lib/legacy/upgrade-legacy-stores` and run from the centralized
// upgradeLegacyStores() entry point.
// ---------------------------------------------------------------------------
import type { KnowledgeBase, KbDocument } from "./types";
import { createEmptyKbStore } from "@/lib/db/store-factories";
import { upgradeLegacyStores } from "@/lib/legacy/upgrade-legacy-stores";

export type KbStoreState = {
  kbs: Map<string, KnowledgeBase>;
  docs: Map<string, KbDocument>;
  seeded: boolean;
};

const g = globalThis as unknown as { __KAI_KB_STORE__?: KbStoreState };

export function getKbStore(): KbStoreState {
  if (!g.__KAI_KB_STORE__) g.__KAI_KB_STORE__ = createEmptyKbStore();
  // All legacy row backfills (ownerId/version/workspaceId + store shape
  // upgrades) live in the single upgradeLegacyStores() entry point.
  upgradeLegacyStores();
  return g.__KAI_KB_STORE__;
}
