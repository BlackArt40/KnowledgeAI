// P0-3: cosine actual-dimension safety + KB embedding-space persistence across restarts.
// Exercises the real provider embedBatch/embedText -> indexChunks -> MemoryVectorStore
// -> search/retrieve path (only the OpenAI SDK transport and Prisma client are mocked).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeBase, KbDocument } from "@/lib/kb/types";

const h = vi.hoisted(() => {
  const makeClient = () => ({
    knowledgeBase: {
      upsert: vi.fn(async (_args: unknown) => ({})),
      findUnique: vi.fn(async (_args: unknown): Promise<{ settings: unknown } | null> => null),
      updateMany: vi.fn(async (_args: unknown) => ({ count: 1 })),
    },
  });
  return {
    dbEnabled: false,
    nullClient: false,
    dbClient: makeClient(),
    embedDim: 1536,
    makeClient,
  };
});

vi.mock("ai", () => ({
  embed: vi.fn(async ({ value }: { value: string }) => ({
    embedding: fakeVector(value, h.embedDim),
    usage: { tokens: 1 },
  })),
  embedMany: vi.fn(async ({ values }: { values: string[] }) => ({
    embeddings: values.map((t) => fakeVector(t, h.embedDim)),
    usage: { tokens: values.length },
  })),
}));

vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: vi.fn(() => ({
    embedding: (modelId: string) => ({ provider: "openai-mock", modelId }),
    chat: (modelId: string) => ({ provider: "openai-mock", modelId }),
  })),
}));

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: () => h.dbEnabled,
  getDb: async () => (h.dbEnabled && !h.nullClient ? h.dbClient : null),
}));

import { indexChunks, search, clearKb, getKbEmbeddingSpace, resolveKbEmbeddingSpace } from "./vector-index";
import { retrieve } from "./retriever";
import { indexDocument } from "./indexer";
import { searchBM25 } from "./bm25";
import { getKbStore } from "@/lib/kb/state";
import { hydrateKb } from "@/lib/db/hydrate/identity";
import { DEFAULT_SETTINGS } from "@/lib/kb/meta";

/**
 * Deterministic unit vector of arbitrary dimension:
 * "HIGH" aligns at angle 0 (strongly parallel to query), "MID" at 0.4 rad,
 * "LOW" at 1.2 rad, "QUERY" at 0 rad. Cosine ranking must be HIGH > MID > LOW.
 */
function fakeVector(text: string, dim: number): number[] {
  const angle = text.includes("QUERY") ? 0 : text.includes("HIGH") ? 0.02 : text.includes("MID") ? 0.4 : 1.2;
  const v = new Array<number>(dim).fill(0);
  v[0] = Math.cos(angle);
  v[1] = Math.sin(angle);
  if (text.includes("LOW")) v[2] = 0.5;
  const norm = Math.hypot(...v.slice(0, 3)) || 1;
  v[0] /= norm;
  v[1] /= norm;
  v[2] /= norm;
  return v;
}

let seq = 0;

beforeEach(() => {
  vi.unstubAllEnvs();
  h.dbEnabled = false;
  h.nullClient = false;
  h.dbClient = h.makeClient();
  h.embedDim = 1536;
  for (const k of ["__KAI_VS__", "__KAI_BM25__", "__KAI_BM25_DOCS__", "__KAI_KB_STORE__"]) {
    delete (globalThis as Record<string, unknown>)[k];
  }
  globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function installKb(kbId: string): KnowledgeBase {
  const kb: KnowledgeBase = {
    id: kbId,
    name: kbId,
    desc: "",
    color: "",
    initial: "K",
    ownerId: "usr_owner",
    workspaceId: "ws_default",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    settings: { ...DEFAULT_SETTINGS },
    version: 1,
  };
  const store = getKbStore();
  store.seeded = true; // never run demo seed in these unit tests
  store.kbs.set(kb.id, kb);
  return kb;
}

function kbDoc(kbId: string, id: string, content: string): KbDocument {
  return {
    id,
    kbId,
    name: `${id}.md`,
    type: "markdown",
    size: content.length,
    status: "ready",
    progress: 100,
    chunks: 1,
    content,
    uploadedAt: Date.now(),
  };
}

describe("1536 / 3072 OpenAI-dimension vectors in memory vector store", () => {
  it.each([1536, 3072])(
    "ranks by real cosine similarity (not insertion order) for dim=%i via provider embedBatch/embedText",
    async (dim) => {
      vi.stubEnv("OPENAI_API_KEY", "test-key");
      h.embedDim = dim;
      const kbId = `kb-dim-${dim}-${++seq}`;

      // Insert in deliberately WRONG similarity order: LOW, MID, HIGH.
      // With the old hard-coded DIM=2048 cosine loop, scores were NaN and memory
      // search preserved insertion order (LOW, MID, HIGH).
      await indexChunks(kbId, "doc-low", "LOW.md", ["LOW topic"]);
      await indexChunks(kbId, "doc-mid", "MID.md", ["MID topic"]);
      await indexChunks(kbId, "doc-high", "HIGH.md", ["HIGH topic"]);

      const { embedText } = await import("@/lib/llm/provider");
      const qv = await embedText("QUERY topic");
      expect(qv.length).toBe(dim);

      const hits = await search(kbId, qv, 3);
      expect(hits.map((r) => r.docId)).toEqual(["doc-high", "doc-mid", "doc-low"]);
      expect(hits.every((r) => Number.isFinite(r.score) && !Number.isNaN(r.score))).toBe(true);
      expect(hits[0].score).toBeGreaterThan(hits[1].score);
      expect(hits[1].score).toBeGreaterThan(hits[2].score);
    }
  );
});

describe("KB embedding space persisted in KnowledgeBase.settings", () => {
  it("writes embeddingSpace into KB settings on first index and keeps it across memory-index reset", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    h.embedDim = 1536;
    const kbId = `kb-space-persist-${++seq}`;
    const kb = installKb(kbId);

    const first = await indexChunks(kbId, "doc-a", "a.md", ["HIGH initial doc"]);
    expect(first.indexed).toBe(true);
    expect(kb.settings.embeddingSpace).toMatchObject({ dim: 1536, model: "text-embedding-3-small" });

    // Simulate restart of RAG caches while KB settings object survives.
    globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
    expect(getKbEmbeddingSpace(kbId)).toBeUndefined();

    // Switch back to local 2048-dim embeddings: cross-space write must be blocked
    // and a query must degrade to BM25 (skipVector) instead of mixing spaces.
    vi.stubEnv("OPENAI_API_KEY", "");
    const kbDocRecord = kbDoc(kbId, "doc-b", "独特关键词甲乙丙 文档正文内容");
    const res = await indexDocument(kbDocRecord, kb.settings);
    expect(res.vectorIndexed).toBe(false);
    expect(res.skipped).toBe("space-mismatch");
    expect(searchBM25(kbId, "独特关键词甲乙丙", 5).length).toBeGreaterThan(0);

    const out = await retrieve(kbId, "独特关键词甲乙丙", 3);
    expect(out.length).toBeGreaterThan(0);
    expect(out.some((c) => c.docId === "doc-b")).toBe(true);
    expect(out.every((c) => c.text.includes("独特关键词"))).toBe(true);
  });

  it("recovers space from DB after real hydrateKb drops non-whitelist settings keys", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    h.embedDim = 1024;
    h.dbEnabled = true;
    const kbId = `kb-space-coldboot-${++seq}`;
    const kb = installKb(kbId);

    await indexChunks(kbId, "doc-a", "a.md", ["初始向量切片"]);
    const persistedSettings = JSON.parse(
      JSON.stringify(kb.settings)
    ) as Record<string, unknown>;
    expect(persistedSettings.embeddingSpace).toMatchObject({ dim: 1024 });
    expect(h.dbClient.knowledgeBase.upsert).toHaveBeenCalled();

    // Full cold restart: wipe globalThis slots, run the REAL hydrateKb on the DB row.
    delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
    globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
    const fakeRow = {
      id: kb.id,
      name: kb.name,
      description: "",
      ownerId: kb.ownerId,
      workspaceId: kb.workspaceId,
      color: "",
      createdAt: new Date(kb.createdAt),
      updatedAt: new Date(kb.updatedAt),
      settings: persistedSettings,
    } as unknown as Parameters<typeof hydrateKb>[0];
    const storeAfterRestart = getKbStore(); // ensureStores() equivalent before hydrateKb
    hydrateKb(fakeRow);

    // hydrateKb only picks user-facing keys -> memory settings lack embeddingSpace.
    const hydratedKb = storeAfterRestart.kbs.get(kbId)!;
    expect(hydratedKb.settings.embeddingSpace).toBeUndefined();

    h.dbClient.knowledgeBase.findUnique.mockResolvedValueOnce({ settings: persistedSettings });
    const resolved = await resolveKbEmbeddingSpace(kbId);
    expect(resolved?.dim).toBe(1024);

    // Now switch provider to another dim (3072) -> still blocked from polluting KB.
    h.dbClient.knowledgeBase.findUnique.mockResolvedValue({ settings: persistedSettings });
    h.embedDim = 3072;
    globalThis.__KAI_KB_EMBED_SPACE__ = new Map();
    const res = await indexChunks(kbId, "doc-new", "new.md", ["换模型后的新切片"]);
    expect(res).toEqual({ indexed: false, dim: 3072, skipped: "space-mismatch" });
  });

  it("clearKb removes persisted space metadata and allows rebuilding with a new model", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    h.embedDim = 1536;
    h.dbEnabled = true;
    const kbId = `kb-space-clear-${++seq}`;
    const kb = installKb(kbId);
    await indexChunks(kbId, "doc-a", "a.md", ["initial"]);
    expect(kb.settings.embeddingSpace?.dim).toBe(1536);

    h.embedDim = 768;
    await clearKb(kbId);
    expect(getKbEmbeddingSpace(kbId)).toBeUndefined();
    expect(kb.settings.embeddingSpace).toBeUndefined();
    expect(h.dbClient.knowledgeBase.updateMany).toHaveBeenCalled();
    const updateArgs = h.dbClient.knowledgeBase.updateMany.mock.calls[0][0] as {
      data: { settings: Record<string, unknown> };
    };
    expect(updateArgs.data.settings).not.toHaveProperty("embeddingSpace");

    // Rebuild with a completely different dim now succeeds.
    const rebuilt = await indexChunks(kbId, "doc-new", "b.md", ["rebuilt"]);
    expect(rebuilt.indexed).toBe(true);
    expect(rebuilt.dim).toBe(768);

    // clearKb for a KB absent from memory still cleans DB settings without upserting.
    h.dbClient.knowledgeBase.findUnique.mockResolvedValueOnce({
      settings: { chunkSize: 500, embeddingSpace: { dim: 768, model: "m", at: 1 } },
    });
    await clearKb(kbId);
    const lastUpdate = h.dbClient.knowledgeBase.updateMany.mock.calls.at(-1)![0] as {
      data: { settings: Record<string, unknown> };
    };
    expect(lastUpdate.data.settings).not.toHaveProperty("embeddingSpace");

    // KB row already deleted (findUnique -> null): no-op without throwing.
    h.dbClient.knowledgeBase.findUnique.mockResolvedValueOnce(null);
    await expect(clearKb("kb-already-deleted")).resolves.toBeUndefined();
  });

  it("tolerates DB lookup errors / null client and invalid stored space payloads", async () => {
    h.dbEnabled = true;
    h.dbClient.knowledgeBase.findUnique.mockRejectedValueOnce(new Error("connection reset"));
    expect(await resolveKbEmbeddingSpace("kb-db-down")).toBeUndefined();

    // getDb() returns null even though isDbEnabled() is true
    h.nullClient = true;
    expect(await resolveKbEmbeddingSpace("kb-null-client")).toBeUndefined();
    await expect(clearKb("kb-null-client")).resolves.toBeUndefined();
    h.nullClient = false;

    // invalid shape (dim <= 0) ignored
    h.dbClient.knowledgeBase.findUnique.mockResolvedValueOnce({
      settings: { embeddingSpace: { dim: -1, model: "bad" } },
    });
    expect(await resolveKbEmbeddingSpace("kb-invalid-space")).toBeUndefined();

    // at missing -> defaults to 0
    h.dbClient.knowledgeBase.findUnique.mockResolvedValueOnce({
      settings: { embeddingSpace: { dim: 512, model: "custom" } },
    });
    expect(await resolveKbEmbeddingSpace("kb-partial-space")).toEqual({
      dim: 512,
      model: "custom",
      at: 0,
    });
  });
});
