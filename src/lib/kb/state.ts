// ---------------------------------------------------------------------------
// In-memory KB store state + legacy-row backfill (P1-1 split).
//
// Structured to be swapped for PostgreSQL/Prisma + pgvector; persisted on
// globalThis so dev HMR keeps a single instance. Reading the store is the one
// place we backfill fields added after the first rows were created
// (ownerId P4-1, OCC version P4-1, workspaceId P4-3).
// ---------------------------------------------------------------------------
import type { KnowledgeBase, KbDocument } from "./types";
import { DEFAULT_WORKSPACE_ID } from "@/lib/workspace/store";
import { createEmptyKbStore } from "@/lib/db/store-factories";

export type KbStoreState = {
  kbs: Map<string, KnowledgeBase>;
  docs: Map<string, KbDocument>;
  seeded: boolean;
};

const g = globalThis as unknown as { __KAI_KB_STORE__?: KbStoreState };

/** Idempotent migration for rows created before ownerId/version/workspaceId. */
function upgradeLegacyKbStore(store: KbStoreState): void {
  for (const kb of store.kbs.values()) {
    if (!kb.ownerId) (kb as KnowledgeBase).ownerId = "usr_owner";
    if (typeof (kb as KnowledgeBase).version !== "number") (kb as KnowledgeBase).version = 1;
    if (!(kb as KnowledgeBase).workspaceId) (kb as KnowledgeBase).workspaceId = DEFAULT_WORKSPACE_ID;
  }
}

export function getKbStore(): KbStoreState {
  if (!g.__KAI_KB_STORE__) {
    g.__KAI_KB_STORE__ = createEmptyKbStore();
  } else {
    upgradeLegacyKbStore(g.__KAI_KB_STORE__);
  }
  return g.__KAI_KB_STORE__;
}
