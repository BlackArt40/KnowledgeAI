// 真库回归（P0-6）：VECTOR_STORE=memory（DB 无 kb_chunks 表）下删工作区 / 注销全链
// 不再报 42P01；VECTOR_STORE=pgvector（kb_chunks 存在且有向量行）下事务内正确清理向量行。
//
// 隔离约定：全部行使用独立随机前缀并只按前缀删除，绝不 TRUNCATE 公共表；
// vitest.db.config.ts fileParallelism=false，单文件内串行执行。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

import { createPgAdapter } from "@/lib/db/adapter";
import {
  createEmptyAuthStore,
  createEmptyWorkspaceStore,
  createEmptyWorkspaceMemberStore,
} from "@/lib/db/store-factories";
import { hydrateUser } from "@/lib/db/hydrate/identity";
import { deleteWorkspaceFromDb, persistWorkspace, persistWorkspaceMember } from "@/lib/db/persist/workspace";
import { deleteWorkspacesOwnedBy } from "@/lib/workspace/store";
import { deleteUser } from "@/lib/auth/store";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
if (DB_URL) process.env.DATABASE_URL = DB_URL;

const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "postgresql://unused") });
const PREFIX = `wsdel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

const g = globalThis as unknown as Record<string, unknown>;
let createdKbChunksTable = false;

async function kbChunksRegclass(): Promise<string | null> {
  const rows = (await prisma.$queryRawUnsafe(
    "SELECT to_regclass('kb_chunks')::text AS regclass"
  )) as Array<{ regclass?: string | null }>;
  return rows[0]?.regclass ?? null;
}

async function makeUser(tag: string) {
  const id = `${PREFIX}_${tag}`;
  const row = await prisma.user.create({
    data: {
      id,
      email: `${id}@example.test`,
      name: `Owner ${tag}`,
      passwordHash: null,
      role: "EDITOR",
      status: "ACTIVE",
    },
  });
  hydrateUser(row);
  return row;
}

async function makeWorkspaceWithKbDoc(ownerId: string, tag: string) {
  const wsId = `${PREFIX}_ws_${tag}`;
  const kbId = `${PREFIX}_kb_${tag}`;
  const docId = `${PREFIX}_doc_${tag}`;
  await persistWorkspace({
    id: wsId,
    name: `WS ${tag}`,
    plan: "free",
    ownerId,
    brandColor: "indigo",
    createdAt: Date.now(),
  });
  expect(await persistWorkspaceMember({ workspaceId: wsId, userId: ownerId, role: "owner" })).toBe(true);
  // Populate the in-memory workspace map so deleteWorkspacesOwnedBy sees it.
  (g.__KAI_WORKSPACE_STORE__ as Map<string, unknown>).set(wsId, {
    id: wsId,
    name: `WS ${tag}`,
    plan: "free",
    ownerId,
    memberIds: [ownerId],
    createdAt: Date.now(),
    brandColor: "indigo",
  });
  await prisma.knowledgeBase.create({
    data: { id: kbId, name: `KB ${tag}`, ownerId, workspaceId: wsId, settings: {} },
  });
  await prisma.kbDocument.create({
    data: {
      id: docId,
      kbId,
      name: `${tag}.md`,
      size: 32,
      type: "markdown",
      status: "ready",
      content: `workspace delete fixture ${tag}`,
    },
  });
  return { wsId, kbId, docId };
}

beforeAll(async () => {
  if (!DB_URL) return;
  await prisma.$connect();
});

afterAll(async () => {
  if (!DB_URL) return;
  // Clean only this file's rows (kb_chunks has no FK -> explicit prefix cleanup).
  if (await kbChunksRegclass()) {
    await prisma.$executeRawUnsafe(`DELETE FROM kb_chunks WHERE kb_id LIKE '${PREFIX}_%'`).catch(() => {});
  }
  await prisma.kbDocument.deleteMany({ where: { id: { startsWith: `${PREFIX}_` } } });
  await prisma.knowledgeBase.deleteMany({ where: { id: { startsWith: `${PREFIX}_` } } });
  await prisma.workspaceMember.deleteMany({ where: { workspaceId: { startsWith: `${PREFIX}_` } } });
  await prisma.workspace.deleteMany({ where: { id: { startsWith: `${PREFIX}_` } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: `${PREFIX}_` } } });
  if (createdKbChunksTable) {
    await prisma.$executeRawUnsafe("DROP TABLE IF EXISTS kb_chunks").catch(() => {});
  }
  await prisma.$disconnect();
});

suite("deleteWorkspaceFromDb 真库（kb_chunks 存在性防御）", () => {
  it.skipIf(process.env.VECTOR_STORE === "pgvector")(
    "memory 模式无 kb_chunks 表：删工作区 + 注销账号全链成功且 DB 行真实删除",
    async () => {
      expect(await kbChunksRegclass()).toBeNull();

      g.__KAI_USER_STORE__ = createEmptyAuthStore();
      g.__KAI_WORKSPACE_STORE__ = createEmptyWorkspaceStore();
      g.__KAI_WORKSPACE_MEMBER_STORE__ = createEmptyWorkspaceMemberStore();

      const owner = await makeUser("mem_owner");
      const w1 = await makeWorkspaceWithKbDoc(owner.id, "a");
      const w2 = await makeWorkspaceWithKbDoc(owner.id, "b");

      // 直接路径：deleteWorkspaceFromDb 在无 kb_chunks 表时返回 true 且删除 Workspace。
      expect(await deleteWorkspaceFromDb(w1.wsId)).toBe(true);
      expect(await prisma.workspace.findUnique({ where: { id: w1.wsId } })).toBeNull();
      expect(await prisma.workspaceMember.count({ where: { workspaceId: w1.wsId } })).toBe(0);
      (g.__KAI_WORKSPACE_STORE__ as Map<string, unknown>).delete(w1.wsId);

      // store 层全链：deleteWorkspacesOwnedBy（DB-first 删工作区）+ deleteUser（注销删号）。
      expect(await deleteWorkspacesOwnedBy(owner.id)).toBe(1);
      expect(await prisma.workspace.findUnique({ where: { id: w2.wsId } })).toBeNull();
      expect(await prisma.user.findUnique({ where: { id: owner.id } })).not.toBeNull();

      expect(await deleteUser(owner.id)).toBe(true);
      expect(await prisma.user.findUnique({ where: { id: owner.id } })).toBeNull();
      // User FK 级联清掉其名下 KB 与文档，无残留。
      expect(await prisma.knowledgeBase.findUnique({ where: { id: w2.kbId } })).toBeNull();
      expect(await prisma.kbDocument.findUnique({ where: { id: w2.docId } })).toBeNull();
      expect(g.__KAI_WORKSPACE_STORE__ as Map<string, unknown>).toBeDefined();
      expect((g.__KAI_WORKSPACE_STORE__ as Map<string, unknown>).has(w1.wsId)).toBe(false);
      expect((g.__KAI_WORKSPACE_STORE__ as Map<string, unknown>).has(w2.wsId)).toBe(false);
    }
  );

  it.skipIf(process.env.VECTOR_STORE !== "pgvector")(
    "pgvector 模式 kb_chunks 存在：事务内只清本工作区 KB 的向量行并删除 Workspace",
    async () => {
      createdKbChunksTable = (await kbChunksRegclass()) === null;
      await prisma.$executeRawUnsafe("CREATE EXTENSION IF NOT EXISTS vector");
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS kb_chunks (
          id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
          kb_id TEXT NOT NULL,
          doc_id TEXT NOT NULL,
          doc_name TEXT NOT NULL,
          chunk_index INT NOT NULL,
          text TEXT NOT NULL,
          embedding vector(4096)
        )
      `);
      expect(await kbChunksRegclass()).not.toBeNull();

      g.__KAI_USER_STORE__ = createEmptyAuthStore();
      g.__KAI_WORKSPACE_STORE__ = createEmptyWorkspaceStore();
      g.__KAI_WORKSPACE_MEMBER_STORE__ = createEmptyWorkspaceMemberStore();

      const owner = await makeUser("vec_owner");
      const target = await makeWorkspaceWithKbDoc(owner.id, "vec_target");
      // Same owner, different workspace: vectors of other workspaces must survive.
      const keepWsId = `${PREFIX}_ws_vec_keep`;
      const keepKbId = `${PREFIX}_kb_vec_keep`;
      await prisma.knowledgeBase.create({
        data: { id: keepKbId, name: "KB keep", ownerId: owner.id, workspaceId: keepWsId, settings: {} },
      });

      await prisma.$executeRawUnsafe(
        `INSERT INTO kb_chunks (kb_id, doc_id, doc_name, chunk_index, text) VALUES ($1, $2, 't.md', 0, 'vec text')`,
        target.kbId,
        target.docId
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO kb_chunks (kb_id, doc_id, doc_name, chunk_index, text) VALUES ($1, $2, 'k.md', 0, 'keep text')`,
        keepKbId,
        `${keepKbId}_doc`
      );

      expect(await deleteWorkspaceFromDb(target.wsId)).toBe(true);
      expect(await prisma.workspace.findUnique({ where: { id: target.wsId } })).toBeNull();
      const targetVec = (await prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::int AS n FROM kb_chunks WHERE kb_id = '${target.kbId}'`
      )) as Array<{ n: number }>;
      expect(Number(targetVec[0]?.n)).toBe(0);
      const keepVec = (await prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::int AS n FROM kb_chunks WHERE kb_id = '${keepKbId}'`
      )) as Array<{ n: number }>;
      expect(Number(keepVec[0]?.n)).toBe(1);
    }
  );
});
