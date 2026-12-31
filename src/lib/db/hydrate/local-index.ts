// ---------------------------------------------------------------------------
// Cross-process local index sync for single-doc reloads (P0-1).
//
// With QUEUE_CONSUMER=worker + VECTOR_STORE=memory, doc-process runs in the worker
// process and indexes into the worker's memory. Web reloads the ready row via
// loadDocFromDb() and must rebuild its OWN BM25/vector index locally.
//
// Pure process-local state (module Map, no __KAI_* global slot):
//   - indexedVersions records the doc version last built by this process so
//     ordinary polls of an unchanged ready doc never re-index it.
//   - inflight coalesces concurrent reload triggers into one shared build.
//   - We never write back to the store or persistDoc here, so version/status
//     never change because of index rebuilds (no feedback loop).
// ---------------------------------------------------------------------------
import { getGlobalSlot } from "../global-slot";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

interface KbStoreSlot {
  kbs: Map<string, { settings?: KbSettings }>;
  docs: Map<string, KbDocument>;
}

const DEFAULT_SETTINGS: KbSettings = {
  chunkSize: 500,
  chunkOverlap: 50,
  embeddingModel: "text-embedding-3-small",
  topK: 5,
};

const MAX_TRACKED_DOCS = 10_000;
const indexedVersions = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();

function rememberIndexedVersion(docId: string, version: number): void {
  // Refresh insertion order so long-lived entries don't evict first.
  indexedVersions.delete(docId);
  indexedVersions.set(docId, version);
  if (indexedVersions.size > MAX_TRACKED_DOCS) {
    const oldest = indexedVersions.keys().next().value;
    if (oldest !== undefined) indexedVersions.delete(oldest);
  }
}

/**
 * Ensure the local in-memory index holds `version` of a ready document.
 * No-op for non-ready rows, or unchanged ready docs already indexed locally.
 */
export async function ensureLocalDocIndexSynced(
  docId: string,
  status: string,
  version: number,
  prev?: { status: string; version?: number }
): Promise<void> {
  if (status !== "ready") return;
  const becameReady = prev ? prev.status !== "ready" : true;
  const versionChanged = prev ? (prev.version ?? 1) !== version : false;
  const localVersionMissing = indexedVersions.get(docId) !== version;
  if (!becameReady && !versionChanged && !localVersionMissing) return;

  const existing = inflight.get(docId);
  if (existing) {
    await existing;
    return;
  }

  const task = rebuildFromLatestSnapshot(docId).finally(() => {
    inflight.delete(docId);
  });
  inflight.set(docId, task);
  await task;
}

async function rebuildFromLatestSnapshot(docId: string): Promise<void> {
  const { rebuildLocalDocIndex } = await import("@/lib/rag/indexer");
  // If a newer version lands while embedding is in flight, rebuild once more
  // from the newer snapshot rather than marking the stale version as current.
  for (let attempt = 0; attempt < 3; attempt++) {
    const store = getGlobalSlot<KbStoreSlot>("__KAI_KB_STORE__");
    const doc = store?.docs.get(docId);
    if (!doc || doc.status !== "ready") return;
    const settings = store?.kbs.get(doc.kbId)?.settings ?? DEFAULT_SETTINGS;
    const builtVersion = doc.version ?? 1;

    await rebuildLocalDocIndex(doc, settings);

    const after = getGlobalSlot<KbStoreSlot>("__KAI_KB_STORE__")?.docs.get(docId);
    if (after && (after.version ?? 1) === builtVersion) {
      rememberIndexedVersion(docId, builtVersion);
      return;
    }
  }
}
