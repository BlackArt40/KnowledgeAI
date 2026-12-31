// Cross-process local index rebuild on loadDocFromDb (P0-1).
// Uses the REAL BM25 / vector index and REAL retrieve() chain (only Prisma is
// faked and rebuildLocalDocIndex is wrapped to count/delay calls while still
// invoking the real implementation).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findDoc: vi.fn(),
  findKb: vi.fn(),
  delayMs: 0,
}));

vi.mock("@/lib/db/prisma", () => ({
  getDb: async () => ({
    kbDocument: { findUnique: mocks.findDoc },
    knowledgeBase: { findUnique: mocks.findKb },
  }),
  isDbEnabled: () => true,
}));

vi.mock("@/lib/rag/indexer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rag/indexer")>();
  return {
    ...actual,
    rebuildLocalDocIndex: vi.fn(async (doc: Parameters<typeof actual.rebuildLocalDocIndex>[0], settings: Parameters<typeof actual.rebuildLocalDocIndex>[1]) => {
      if (mocks.delayMs > 0) await new Promise((r) => setTimeout(r, mocks.delayMs));
      return actual.rebuildLocalDocIndex(doc, settings);
    }),
  };
});

import { loadDocFromDb } from "./load";
import { rebuildLocalDocIndex } from "@/lib/rag/indexer";
import { retrieve } from "@/lib/rag/retriever";
import { searchBM25 } from "@/lib/rag/bm25";
import { createEmptyKbStore } from "@/lib/db/store-factories";

const rebuildSpy = vi.mocked(rebuildLocalDocIndex);
const SETTINGS = { chunkSize: 300, chunkOverlap: 30, embeddingModel: "local", topK: 3 };

let seq = 0;

function setupDoc(opts: { status?: string; version?: number; content?: string } = {}) {
  seq += 1;
  const kbId = `kb_p01_${seq}`;
  const docId = `doc_p01_${seq}`;
  const content = opts.content ?? "placeholder";

  const kbRow = {
    id: kbId,
    name: "P01 KB",
    description: "",
    ownerId: "usr_p01",
    workspaceId: "ws_p01",
    settings: SETTINGS,
    createdAt: new Date(1_700_000_000_000),
    updatedAt: new Date(1_700_000_000_000),
  };
  const row = {
    id: docId,
    kbId,
    name: `${docId}.md`,
    type: "markdown",
    size: content.length,
    status: opts.status ?? "queued",
    progress: 0,
    chunks: 0,
    url: null,
    content,
    access: null,
    version: opts.version ?? 1,
    editedBy: null,
    vectorMissing: false,
    createdAt: new Date(1_700_000_000_000),
    uploadedAt: new Date(1_700_000_000_000),
    updatedAt: new Date(1_700_000_000_000),
  };

  const store = createEmptyKbStore() as ReturnType<typeof createEmptyKbStore> & {
    kbs: Map<string, Record<string, unknown>>;
    docs: Map<string, Record<string, unknown>>;
  };
  store.seeded = true;
  store.kbs.set(kbId, {
    id: kbId,
    name: kbRow.name,
    desc: "",
    ownerId: kbRow.ownerId,
    workspaceId: kbRow.workspaceId,
    settings: { ...SETTINGS },
  });
  // Seed the process-memory snapshot (e.g. uploaded doc still queued in web).
  store.docs.set(docId, {
    id: docId,
    kbId,
    name: row.name,
    type: row.type,
    size: row.size,
    status: row.status,
    progress: 0,
    chunks: 0,
    content,
    version: opts.version ?? 1,
    uploadedAt: row.uploadedAt.getTime(),
  });
  (globalThis as Record<string, unknown>).__KAI_KB_STORE__ = store;

  mocks.findDoc.mockResolvedValue(row);
  mocks.findKb.mockResolvedValue(kbRow);
  return { kbId, docId, row, store };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.delayMs = 0;
  delete (globalThis as Record<string, unknown>).__KAI_BM25__;
  delete (globalThis as Record<string, unknown>).__KAI_BM25_DOCS__;
  delete (globalThis as Record<string, unknown>).__KAI_VS__;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadDocFromDb cross-process local index rebuild", () => {
  it("rebuilds local index once on non-terminal -> ready and makes doc searchable via real retrieve()", async () => {
    const keyword = "QuasarZephyrUnique";
    const ctx = setupDoc({ status: "parsing", content: `第一章 ${keyword} 跨进程索引验收正文，用于验证 web 内存检索命中。` });

    // Worker finishes in another process: DB row becomes ready.
    ctx.row.status = "ready";
    ctx.row.progress = 100;

    expect(await loadDocFromDb(ctx.docId)).toBe(true);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
    expect(ctx.store.docs.get(ctx.docId)).toMatchObject({ status: "ready", version: 1 });

    const hits = await retrieve(ctx.kbId, keyword, 5);
    expect(hits.some((c) => c.docId === ctx.docId)).toBe(true);

    // Ordinary reload of an unchanged ready doc must NOT rebuild again.
    expect(await loadDocFromDb(ctx.docId)).toBe(true);
    expect(await loadDocFromDb(ctx.docId)).toBe(true);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent rebuild triggers into a single in-flight build (singleflight)", async () => {
    const ctx = setupDoc({ status: "vectorizing", content: "Singleflight 并发去重验收词汇 NebulaSingleFlight" });
    ctx.row.status = "ready";
    mocks.delayMs = 40;

    const results = await Promise.all([
      loadDocFromDb(ctx.docId),
      loadDocFromDb(ctx.docId),
      loadDocFromDb(ctx.docId),
      loadDocFromDb(ctx.docId),
    ]);
    expect(results).toEqual([true, true, true, true]);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
  });

  it("rebuilds again when a ready doc version changes and drops stale content", async () => {
    const ctx = setupDoc({ status: "ready", version: 1, content: "初版正文包含 LegacyTokenAlpha 词条。" });
    // Local index missing this version on first sync -> builds once.
    expect(await loadDocFromDb(ctx.docId)).toBe(true);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);

    ctx.row.version = 2;
    ctx.row.content = "修订版正文包含 NewTokenOmega 全新词条。";
    expect(await loadDocFromDb(ctx.docId)).toBe(true);
    expect(rebuildSpy).toHaveBeenCalledTimes(2);

    const fresh = await retrieve(ctx.kbId, "NewTokenOmega", 5);
    expect(fresh.some((c) => c.docId === ctx.docId && c.text.includes("NewTokenOmega"))).toBe(true);
    expect(searchBM25(ctx.kbId, "LegacyTokenAlpha", 5).some((r) => r.docId === ctx.docId)).toBe(false);
  });

  it("rebuilds when local version record is missing even if memory already says ready", async () => {
    const ctx = setupDoc({ status: "ready", version: 1, content: "内存已有 ready 但本地索引缺失 LocalMissingFlag" });
    expect(rebuildSpy).not.toHaveBeenCalled();
    await loadDocFromDb(ctx.docId);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
  });

  it("does not rebuild non-ready rows or fail the row reload when index build throws", async () => {
    const ctx = setupDoc({ status: "parsing" });
    ctx.row.status = "chunking";
    await loadDocFromDb(ctx.docId);
    expect(rebuildSpy).not.toHaveBeenCalled();

    ctx.row.status = "ready";
    rebuildSpy.mockRejectedValueOnce(new Error("embed boom"));
    await expect(loadDocFromDb(ctx.docId)).resolves.toBe(true);
    // Failure does not poison version tracking: next reload retries and succeeds.
    await expect(loadDocFromDb(ctx.docId)).resolves.toBe(true);
    expect(rebuildSpy).toHaveBeenCalledTimes(2);
  });

  it("pgvector mode rebuilds local BM25 without touching vector rows", async () => {
    vi.stubEnv("VECTOR_STORE", "pgvector");
    const ctx = setupDoc({ status: "queued", content: "PgVectorBm25Only 共享向量后端只补关键词索引" });
    ctx.row.status = "ready";
    await loadDocFromDb(ctx.docId);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
    expect(searchBM25(ctx.kbId, "PgVectorBm25Only", 5).some((r) => r.docId === ctx.docId)).toBe(true);
    const vs = (globalThis as Record<string, unknown>).__KAI_VS__ as Map<string, unknown[]> | undefined;
    expect(vs?.get(ctx.kbId) ?? []).toHaveLength(0);
  });
});
