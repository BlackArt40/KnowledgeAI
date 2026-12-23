// Knowledge-graph entity/relation persistence.
// Domain persistence implementation; re-exported by ../persist.ts.

import { getDb, isDbEnabled } from "../prisma";
import { bestEffort } from "./core";
import { log } from "@/lib/observability/log";

/** Persist (upsert) a knowledge-graph entity. */
export async function persistEntity(entity: {
  id: string; kbId: string; label: string; type: string;
  mentions: number; docIds: string[]; createdAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      kbId: entity.kbId,
      label: entity.label,
      type: entity.type,
      mentions: entity.mentions,
      docIds: entity.docIds,
    };
    await db.knowledgeEntity.upsert({
      where: { id: entity.id },
      update: data,
      create: { id: entity.id, createdAt: new Date(entity.createdAt), ...data },
    });
  } catch (err) {
    log.error({ err }, "[db] persistEntity error");
  }
}

/** Persist (upsert) a knowledge-graph relation. */
export async function persistRelation(relation: {
  id: string; kbId: string; source: string; target: string; type: string;
  weight: number; docIds: string[]; createdAt: number;
}): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    const data = {
      kbId: relation.kbId,
      source: relation.source,
      target: relation.target,
      type: relation.type,
      weight: relation.weight,
      docIds: relation.docIds,
    };
    await db.knowledgeRelation.upsert({
      where: { id: relation.id },
      update: data,
      create: { id: relation.id, createdAt: new Date(relation.createdAt), ...data },
    });
  } catch (err) {
    log.error({ err }, "[db] persistRelation error");
  }
}

/** Delete a knowledge-graph entity row. */
export async function deleteEntityFromDb(id: string): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.knowledgeEntity.delete({ where: { id } }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] deleteEntityFromDb error");
  }
}

/** Delete a knowledge-graph relation row. */
export async function deleteRelationFromDb(id: string): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;
  try {
    await db.knowledgeRelation.delete({ where: { id } }).catch((err) => bestEffort(err));
  } catch (err) {
    log.error({ err }, "[db] deleteRelationFromDb error");
  }
}
