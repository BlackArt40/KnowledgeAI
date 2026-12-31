// pgvector store: schema bootstrap, HNSW dimension guard, DDL race tolerance,
// and missing-table tolerance. The DB client is mocked - no live Postgres.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: true,
  exec: vi.fn(async (..._args: unknown[]) => 0),
  query: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
}));

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: () => mocks.enabled,
  getDb: async () => ({
    $executeRawUnsafe: mocks.exec,
    $queryRawUnsafe: mocks.query,
  }),
}));

vi.mock("@/lib/observability/log", () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** Fresh module per test - the store keeps a module-level schema cache. */
async function newStore() {
  vi.resetModules();
  const mod = await import("./vector-index-pgvector");
  return new mod.PgVectorStore();
}

const V = (n: number, dim = 1024) =>
  Array.from({ length: n }, () => Float32Array.from({ length: dim }, () => 0.1));

function sqlCalls(): string[] {
  return mocks.exec.mock.calls.map((c) => String(c[0]));
}

beforeEach(() => {
  mocks.enabled = true;
  mocks.exec.mockReset();
  mocks.exec.mockImplementation(async () => 0);
  mocks.query.mockReset();
  mocks.query.mockImplementation(async () => []);
});

describe("schema bootstrap", () => {
  it("creates table + btree indexes, then clears and inserts chunks", async () => {
    const store = await newStore();
    await store.indexChunks("kb_1", "doc_1", "a.md", ["c1", "c2"], V(2));

    const sqls = sqlCalls();
    // pgvector 扩展由应用自己补齐（全新部署不再需要手动 CREATE EXTENSION）
    expect(sqls[0]).toBe("CREATE EXTENSION IF NOT EXISTS vector");
    const createIdx = sqls.findIndex((s) => s.includes("CREATE TABLE IF NOT EXISTS kb_chunks"));
    expect(createIdx).toBe(1);
    expect(sqls[createIdx]).toContain("vector(1024)");
    expect(sqls.some((s) => s.includes("idx_kb_chunks_kb"))).toBe(true);
    expect(sqls.some((s) => s.includes("idx_kb_chunks_doc"))).toBe(true);

    const deleteIdx = sqls.findIndex((s) => s.startsWith("DELETE FROM kb_chunks"));
    const insertIdx = sqls.findIndex((s) => s.startsWith("INSERT INTO kb_chunks"));
    expect(deleteIdx).toBeGreaterThan(-1);
    expect(insertIdx).toBeGreaterThan(deleteIdx);
    expect(sqls.filter((s) => s.startsWith("INSERT INTO kb_chunks"))).toHaveLength(2);
  });

  it("creates the HNSW index when dim <= 2000", async () => {
    const store = await newStore();
    await store.indexChunks("kb_1", "doc_1", "a.md", ["c1"], V(1, 1536));
    expect(sqlCalls().some((s) => s.includes("USING hnsw"))).toBe(true);
  });

  it("skips HNSW above the pgvector 2000-dim limit but still indexes", async () => {
    const store = await newStore();
    await store.indexChunks("kb_1", "doc_1", "a.md", ["c1"], V(1, 4096));

    const sqls = sqlCalls();
    expect(sqls.find((s) => s.includes("CREATE TABLE IF NOT EXISTS kb_chunks"))).toContain("vector(4096)");
    expect(sqls.some((s) => s.includes("USING hnsw"))).toBe(false);
    // exact scan fallback still writes the row
    expect(sqls.some((s) => s.startsWith("INSERT INTO kb_chunks"))).toBe(true);
  });

  it("tolerates a concurrent CREATE EXTENSION race (23505) from another process", async () => {
    const store = await newStore();
    // app + worker 同时首启时，另一个进程刚建好扩展 → pg_extension 上撞 23505
    mocks.exec.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Key (extname)=(vector) already exists"), { code: "23505" });
    });
    await expect(
      store.indexChunks("kb_1", "doc_1", "a.md", ["c1"], V(1))
    ).resolves.toBeUndefined();
    expect(sqlCalls().some((s) => s.includes("CREATE TABLE IF NOT EXISTS kb_chunks"))).toBe(true);
    expect(sqlCalls().some((s) => s.startsWith("INSERT INTO kb_chunks"))).toBe(true);
  });

  it("tolerates a concurrent CREATE TABLE race (23505) from another process", async () => {
    const store = await newStore();
    mocks.exec.mockImplementation(async (sql: unknown) => {
      if (String(sql).includes("CREATE TABLE IF NOT EXISTS kb_chunks")) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      return 0;
    });
    await expect(
      store.indexChunks("kb_1", "doc_1", "a.md", ["c1"], V(1))
    ).resolves.toBeUndefined();
    expect(sqlCalls().some((s) => s.startsWith("INSERT INTO kb_chunks"))).toBe(true);
  });

  it("rejects an invalid embedding dimension before touching the DB", async () => {
    const store = await newStore();
    const bad = [Float32Array.from({ length: 20_000 }, () => 0)];
    await expect(store.indexChunks("kb", "doc", "a.md", ["c"], bad)).rejects.toThrow(
      /invalid pgvector dimension/
    );
  });
});

describe("missing-table tolerance", () => {
  it("clearDoc is a no-op when the table does not exist (42P01)", async () => {
    const store = await newStore();
    mocks.exec.mockRejectedValueOnce(
      Object.assign(new Error('relation "kb_chunks" does not exist'), { code: "42P01" })
    );
    await expect(store.clearDoc("kb_1", "doc_1")).resolves.toBeUndefined();
  });

  it("clearKb is a no-op when the table does not exist (42P01)", async () => {
    const store = await newStore();
    mocks.exec.mockRejectedValueOnce(
      Object.assign(new Error('relation "kb_chunks" does not exist'), { code: "42P01" })
    );
    await expect(store.clearKb("kb_1")).resolves.toBeUndefined();
  });

  it("search returns [] when the table does not exist (42P01)", async () => {
    const store = await newStore();
    mocks.query.mockRejectedValueOnce(
      Object.assign(new Error('relation "kb_chunks" does not exist'), { code: "42P01" })
    );
    await expect(store.search("kb_1", Float32Array.from([0.1]), 5)).resolves.toEqual([]);
  });

  it("chunkCount returns 0 when the table does not exist (42P01)", async () => {
    const store = await newStore();
    mocks.query.mockRejectedValueOnce(
      Object.assign(new Error('relation "kb_chunks" does not exist'), { code: "42P01" })
    );
    await expect(store.chunkCount("kb_1")).resolves.toBe(0);
  });
});

describe("search", () => {
  it("maps pgvector rows to SearchResult", async () => {
    const store = await newStore();
    mocks.query.mockResolvedValueOnce([
      { id: "c1", doc_id: "doc_1", doc_name: "a.md", chunk_index: 0, text: "hello", similarity: 0.87 },
    ]);
    const hits = await store.search("kb_1", Float32Array.from([0.1, 0.2]), 3);
    expect(hits).toEqual([
      { docId: "doc_1", docName: "a.md", chunkIndex: 0, text: "hello", score: 0.87 },
    ]);
  });

  it("returns [] on an embedding dimension mismatch instead of throwing", async () => {
    const store = await newStore();
    mocks.query.mockRejectedValueOnce(
      new Error("different vector dimensions 1024 and 4096")
    );
    await expect(store.search("kb_1", Float32Array.from([0.1]), 3)).resolves.toEqual([]);
  });

  it("returns 0 rows without a database configured", async () => {
    const store = await newStore();
    mocks.enabled = false;
    await expect(store.search("kb_1", Float32Array.from([0.1]), 3)).resolves.toEqual([]);
    await expect(store.chunkCount("kb_1")).resolves.toBe(0);
  });

  it("pushes visibleDocIds down into SQL WHERE before ORDER BY/LIMIT", async () => {
    const store = await newStore();
    mocks.query.mockResolvedValueOnce([
      { doc_id: "pub_1", doc_name: "p.md", chunk_index: 0, text: "public", similarity: 0.9 },
    ]);
    const visible = new Set(["pub_1", "pub_2"]);
    const hits = await store.search("kb_1", Float32Array.from([0.1, 0.2]), 2, visible);
    expect(hits).toHaveLength(1);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, ...params] = mocks.query.mock.calls[0] as [string, ...unknown[]];
    expect(sql).toContain("WHERE kb_id = $1 AND doc_id = ANY($4::text[])");
    expect(params[0]).toBe("kb_1");
    expect(params[2]).toBe(2);
    expect(params[3]).toEqual(["pub_1", "pub_2"]);
  });

  it("short-circuits on an empty visibleDocIds set without querying", async () => {
    const store = await newStore();
    const hits = await store.search("kb_1", Float32Array.from([0.1]), 3, new Set());
    expect(hits).toEqual([]);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("omits the visibility predicate when visibleDocIds is not passed", async () => {
    const store = await newStore();
    await store.search("kb_1", Float32Array.from([0.1]), 3);
    const [sql, ...params] = mocks.query.mock.calls[0] as [string, ...unknown[]];
    expect(sql).not.toContain("doc_id = ANY");
    expect(params).toHaveLength(3);
  });
});
