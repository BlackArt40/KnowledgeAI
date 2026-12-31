import { decideDocAccess } from "@/lib/auth/policy";
import type { Corpus, CorpusDoc } from "./schema";

/**
 * Faithful pure ACL visibility check.
 * `canViewDoc` in src/lib/kb/store.ts resolves store facts and delegates to
 * `decideDocAccess`. Here the corpus stores those exact facts per KB (ownerId,
 * workspaceId, shared access, per-user memberRoles) and doc (access override),
 * so we call the same real `decideDocAccess` predicate with zero global store
 * state.
 */
export function canPrincipalViewDoc(
  corpus: Corpus,
  doc: CorpusDoc,
  userId: string,
  workspaceId: string
): boolean {
  const kb = corpus.kbs.find((k) => k.id === doc.kbId);
  if (!kb) return false;
  return decideDocAccess({
    actor: { id: userId, workspaceId },
    kb: { ownerId: kb.ownerId, workspaceId: kb.workspaceId },
    facts: { memberRole: kb.memberRoles[userId] ?? null, kbAccess: kb.access },
    doc: { access: doc.access },
    mode: "view",
  });
}

export function visibleDocIdsFor(corpus: Corpus, userId: string, workspaceId: string): Set<string> {
  const out = new Set<string>();
  for (const doc of corpus.docs) {
    if (canPrincipalViewDoc(corpus, doc, userId, workspaceId)) out.add(doc.id);
  }
  return out;
}

export function buildChunkIndex(corpus: Corpus): {
  byId: Map<string, { text: string; docId: string; docName: string; chunkIndex: number }>;
  byDocKey: Map<string, string>;
  allIds: string[];
} {
  const byId = new Map<string, { text: string; docId: string; docName: string; chunkIndex: number }>();
  const byDocKey = new Map<string, string>();
  const allIds: string[] = [];
  for (const doc of corpus.docs) {
    doc.chunks.forEach((chunk, idx) => {
      byId.set(chunk.id, { text: chunk.text, docId: doc.id, docName: doc.name, chunkIndex: idx });
      byDocKey.set(`${doc.id}::${idx}`, chunk.id);
      allIds.push(chunk.id);
    });
  }
  return { byId, byDocKey, allIds };
}
