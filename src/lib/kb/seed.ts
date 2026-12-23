// ---------------------------------------------------------------------------
// Demo seed (moved under src/lib/seed/, demo mode only).
//
// Sample indexed content so chat retrieval works out-of-the-box when no DB
// hydration has run. Idempotent via store.seeded; skipped entirely when
// DATABASE_URL is configured (hydrateFromDb loads rows and marks seeded).
// ---------------------------------------------------------------------------
import type { KnowledgeBase, KbDocument } from "./types";
import { SEED_KBS, SEED_DOCS } from "@/lib/seed/kb-data";
import { DEFAULT_SETTINGS, docTypeFromName, estimateChunks } from "./meta";
import { getKbStore } from "./state";
import { startProcessing } from "./processing";
import { indexDocument } from "@/lib/rag/indexer";
import { DEFAULT_WORKSPACE_ID } from "@/lib/workspace/store";
import { uid } from "@/lib/ids";
import { log } from "@/lib/observability/log";
import { isDbEnabled } from "@/lib/db/prisma";

export function seedKbStore(): void {
  const store = getKbStore();
  if (store.seeded || isDbEnabled()) return;
  store.seeded = true;

  const now = Date.now();

  const byName = new Map<string, KnowledgeBase>();
  for (const s of SEED_KBS) {
    const kb: KnowledgeBase = {
      id: s.id,
      name: s.name,
      desc: s.desc,
      color: "",
      initial: s.initial,
      ownerId: "usr_owner",
      createdAt: now - 1000 * 60 * 60 * 24 * 30,
      updatedAt: now,
      settings: { ...DEFAULT_SETTINGS },
      version: 1,
      workspaceId: DEFAULT_WORKSPACE_ID,
    };
    store.kbs.set(kb.id, kb);
    byName.set(kb.name, kb);
  }

  for (const d of SEED_DOCS) {
    const kb = byName.get(d.kbName);
    if (!kb) continue;
    const type = docTypeFromName(d.name);
    const doc: KbDocument = {
      id: uid("doc"),
      kbId: kb.id,
      name: d.name,
      type,
      size: d.size,
      status: d.status,
      progress: d.status === "ready" ? 100 : d.status === "vectorizing" ? 72 : 12,
      chunks: d.status === "ready" ? estimateChunks({ size: d.size, type }, kb.settings) : 0,
      url: undefined,
      content: d.content,
      uploadedAt: now - 1000 * 60 * d.ageMin,
    };
    store.docs.set(doc.id, doc);
    if (d.status === "ready") indexDocument(doc, kb.settings).catch((e) => log.error({ err: e }, "[kb] seed index error"));
    if (d.status === "vectorizing" || d.status === "parsing") startProcessing(doc.id);
  }
}
