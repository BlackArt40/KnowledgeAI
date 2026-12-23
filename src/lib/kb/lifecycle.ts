// ---------------------------------------------------------------------------
// KB lifecycle orchestration (delete path).
//
// The in-memory store (./store) only reads/writes memory. Deletion spans DB,
// vector index, memory, files, knowledge graph and the cleanup queue, so it
// lives here: DB delete is awaited first (throws on failure, memory untouched),
// then vectors/memory are cleared, then best-effort external cleanup runs in
// the background. SSE events are published after memory removal.
// ---------------------------------------------------------------------------
import { getDocument, getKb, listDocuments, removeDocumentFromMemory, removeKbFromMemory } from "./store";
import { clearDoc as vsClearDoc, clearKb as vsClearKb } from "@/lib/rag/vector-index";
import { deleteKbFromDb, deleteDocFromDb } from "@/lib/db/persist";
import { publish } from "@/lib/realtime/bus";
import { log } from "@/lib/observability/log";

export async function deleteKb(id: string): Promise<boolean> {
  const kb = getKb(id);
  if (!kb) return false;
  const docs = listDocuments(id);

  // DB is the recovery copy: delete it first and wait for the result. On
  // failure throw so the route returns 5xx and memory stays intact (the KB
  // must not "resurrect" on restart after its files/vectors are gone).
  const persisted = await deleteKbFromDb(id);
  if (!persisted) throw new Error(`deleteKb: DB delete failed for ${id}`);
  await vsClearKb(id);
  removeKbFromMemory(id);
  publish(`kb:${id}`, { type: "deleted", kbId: id });

  // Background cleanup: knowledge graph, files, and remote/local index cleanup.
  void import("@/lib/knowledge-graph/store")
    .then(({ clearKbGraph }) => clearKbGraph(id))
    .catch((e) => log.warn({ err: e }, "[kb] graph clear error"));
  void import("@/lib/storage")
    .then(async ({ deleteDocFile, deleteKbUploads }) => {
      await Promise.allSettled(docs.map((d) => deleteDocFile(id, d.id, d.name)));
      await deleteKbUploads(id);
    })
    .catch((e) => log.warn({ err: e }, "[kb] kb file delete failed"));
  void import("@/lib/queue")
    .then(({ enqueue }) =>
      enqueue("index-cleanup", {
        kbId: id,
        // Carry the tenant id: cleanup workers enforce workspace filtering.
        workspaceId: kb.workspaceId,
      })
    )
    .catch((e) => log.warn({ err: e }, "[kb] index-cleanup enqueue failed"));
  return true;
}

export async function deleteDocument(docId: string): Promise<boolean> {
  const doc = getDocument(docId);
  if (!doc) return false;

  // DB first; failure throws and leaves memory untouched.
  const persisted = await deleteDocFromDb(docId);
  if (!persisted) throw new Error(`deleteDocument: DB delete failed for ${docId}`);
  await vsClearDoc(doc.kbId, docId);
  removeDocumentFromMemory(docId);
  publish(`kb:${doc.kbId}`, { type: "doc_deleted", kbId: doc.kbId, docId });

  // Background cleanup: file delete + queue-driven index cleanup.
  void import("@/lib/storage")
    .then(({ deleteDocFile }) => deleteDocFile(doc.kbId, docId, doc.name))
    .catch((e) => log.warn({ err: e }, "[kb] doc file delete failed"));
  void import("@/lib/queue")
    .then(({ enqueue }) =>
      enqueue("index-cleanup", {
        kbId: doc.kbId,
        docId,
        workspaceId: getKb(doc.kbId)?.workspaceId,
      })
    )
    .catch((e) => log.warn({ err: e }, "[kb] index-cleanup enqueue failed"));
  return true;
}
