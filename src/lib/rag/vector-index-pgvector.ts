// ---------------------------------------------------------------------------
// PgVectorStore - PostgreSQL + pgvector extension for production vector search.
//
// Requires:
//   1. PostgreSQL with the pgvector package available (pgvector/pgvector image,
//      or the extension installed on the server). The extension itself is
//      created by ensureVectorExtension() on first use - no manual SQL needed
//      as long as the app's role may CREATE EXTENSION.
//   2. VECTOR_STORE=pgvector + DATABASE_URL in .env.local
//   3. @prisma/client installed
//
// Uses Prisma raw queries for vector operations ($queryRawUnsafe / $executeRawUnsafe).
//
// ANN index: HNSW on the embedding column. pgvector caps HNSW at 2000
// dimensions, so wider embeddings (e.g. Qwen3-Embedding-8B = 4096) skip the
// ANN index and fall back to an exact scan - correct, just slower. Logged once
// per process so the downgrade is visible instead of silent.
//
// Table schema (auto-created on first use):
//   CREATE TABLE IF NOT EXISTS kb_chunks (
//     id          TEXT PRIMARY KEY,
//     kb_id       TEXT NOT NULL,
//     doc_id      TEXT NOT NULL,
//     doc_name    TEXT NOT NULL,
//     chunk_index INT NOT NULL,
//     text        TEXT NOT NULL,
//     embedding   vector(<dim>)
//   );
//   CREATE INDEX ... USING hnsw (embedding vector_cosine_ops);  -- dim <= 2000 only
//
// Concurrency: app and worker both call ensureSchema() against the same DB.
// CREATE ... IF NOT EXISTS still races at the catalog level (duplicate
// pg_class entry / 23505), so DDL here tolerates those benign errors.
// ---------------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";
import { getDb, isDbEnabled } from "@/lib/db/prisma";
import { log } from "@/lib/observability/log";
import type { VectorStore, SearchResult } from "./vector-index-interface";

/** pgvector HNSW indexes support at most 2000 dimensions. */
const HNSW_MAX_DIM = 2000;
/** pgvector `vector` columns support up to 16000 dimensions. */
const VECTOR_MAX_DIM = 16000;

let initialized = false;
let vectorDim = 0;
const warned = new Set<string>();

function warnOnce(key: string, msg: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  log.warn(msg);
}

function errCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/** CREATE ... IF NOT EXISTS can still lose a race in another process. */
function isConcurrentDdlRace(err: unknown): boolean {
  const code = errCode(err);
  // 23505 unique_violation (pg_class), 42P07 duplicate_table, 42710 duplicate_object
  return code === "23505" || code === "42P07" || code === "42710";
}

/** The kb_chunks table has not been created yet - nothing to read/clear. */
function isUndefinedTable(err: unknown): boolean {
  return errCode(err) === "42P01";
}

/** Query/index dims disagree with the indexed column - treat as no matches. */
function isDimMismatch(err: unknown): boolean {
  return err instanceof Error && /different vector dimensions/i.test(err.message);
}

/** Run DDL, ignoring benign concurrent-create errors. */
async function execDdl(db: PrismaClient, sql: string): Promise<void> {
  try {
    await db.$executeRawUnsafe(sql);
  } catch (err) {
    if (isConcurrentDdlRace(err)) return;
    throw err;
  }
}

/** Detect vector dimension from the first embedding we see. */
function detectDim(vectors: Float32Array[]): number {
  if (vectors.length > 0 && vectors[0].length > 0) return vectors[0].length;
  return 1536; // default OpenAI embedding dim
}

function assertValidDim(dim: number): number {
  const d = Math.trunc(dim);
  if (!Number.isFinite(d) || d <= 0 || d > VECTOR_MAX_DIM) {
    throw new Error(`invalid pgvector dimension: ${dim}`);
  }
  return d;
}

/** Convert Float32Array to pgvector string format: "[0.1,0.2,...]" */
function toPgVector(v: Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}

/**
 * pgvector 扩展是运行时前置条件，由应用自己补齐（idempotent）。
 *
 * 之前只写在注释里「需要手动 CREATE EXTENSION vector」，导致全新部署
 * （docker compose up / 托管 PG）第一次检索才 500：type "vector" does not exist。
 * 这里在建表前先装扩展，失败时给出可执行的提示（需要 superuser 或已授予权限），
 * 而不是让调用方看到一条裸 SQL 报错。
 */
async function ensureVectorExtension(db: PrismaClient): Promise<void> {
  try {
    // 走 execDdl：app/worker 同时首启时 `CREATE EXTENSION IF NOT EXISTS` 仍可能在
    // pg_extension 上撞 23505（另一个进程刚建好），这类良性竞争必须吞掉。
    await execDdl(db, `CREATE EXTENSION IF NOT EXISTS vector`);
  } catch (err) {
    warnOnce(
      "extension",
      `[rag] CREATE EXTENSION vector 失败：当前数据库角色无权安装 pgvector，请由 DBA 执行 ` +
        `CREATE EXTENSION vector;（或使用 pgvector/pgvector 镜像并授予权限）。原始错误：${
          err instanceof Error ? err.message : String(err)
        }`
    );
    throw err;
  }
}

/** Ensure the kb_chunks table + indexes exist (idempotent, race-tolerant). */
async function ensureSchema(db: PrismaClient, rawDim: number): Promise<void> {
  const dim = assertValidDim(rawDim);
  if (initialized && dim === vectorDim) return;

  await ensureVectorExtension(db);
  await execDdl(
    db,
    `CREATE TABLE IF NOT EXISTS kb_chunks (
       id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
       kb_id       TEXT NOT NULL,
       doc_id      TEXT NOT NULL,
       doc_name    TEXT NOT NULL,
       chunk_index INT NOT NULL,
       text        TEXT NOT NULL,
       embedding   vector(${dim})
     )`
  );
  await execDdl(db, `CREATE INDEX IF NOT EXISTS idx_kb_chunks_kb ON kb_chunks (kb_id)`);
  await execDdl(db, `CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks (doc_id)`);

  if (dim <= HNSW_MAX_DIM) {
    await execDdl(
      db,
      `CREATE INDEX IF NOT EXISTS idx_kb_chunks_emb
         ON kb_chunks USING hnsw (embedding vector_cosine_ops)`
    );
  } else {
    // Exact scan still returns correct results; only recall latency differs.
    warnOnce(
      `hnsw:${dim}`,
      `[rag] embedding dim ${dim} > pgvector HNSW limit ${HNSW_MAX_DIM}; skipping ANN index (exact scan)`
    );
  }

  vectorDim = dim;
  initialized = true;
}

interface PgChunkRow {
  id: string;
  doc_id: string;
  doc_name: string;
  chunk_index: number;
  text: string;
  similarity: number;
}

export class PgVectorStore implements VectorStore {
  private async db(): Promise<PrismaClient | null> {
    if (!isDbEnabled()) return null;
    return getDb();
  }

  async indexChunks(
    kbId: string,
    docId: string,
    docName: string,
    chunks: string[],
    vectors: Float32Array[]
  ): Promise<void> {
    const db = await this.db();
    if (!db) return;

    await ensureSchema(db, detectDim(vectors));

    // Remove existing chunks for this doc (re-index safe)
    await db.$executeRawUnsafe(
      `DELETE FROM kb_chunks WHERE kb_id = $1 AND doc_id = $2`,
      kbId,
      docId
    );

    // Batch insert
    for (let i = 0; i < chunks.length; i++) {
      await db.$executeRawUnsafe(
        `INSERT INTO kb_chunks (kb_id, doc_id, doc_name, chunk_index, text, embedding)
         VALUES ($1, $2, $3, $4, $5, $6::vector)`,
        kbId,
        docId,
        docName,
        i,
        chunks[i],
        toPgVector(vectors[i])
      );
    }
  }

  async clearDoc(kbId: string, docId: string): Promise<void> {
    const db = await this.db();
    if (!db) return;
    try {
      await db.$executeRawUnsafe(
        `DELETE FROM kb_chunks WHERE kb_id = $1 AND doc_id = $2`,
        kbId,
        docId
      );
    } catch (err) {
      // Never indexed -> the table may not exist yet. Clearing is a no-op.
      if (isUndefinedTable(err)) return;
      throw err;
    }
  }

  async clearKb(kbId: string): Promise<void> {
    const db = await this.db();
    if (!db) return;
    try {
      await db.$executeRawUnsafe(`DELETE FROM kb_chunks WHERE kb_id = $1`, kbId);
    } catch (err) {
      if (isUndefinedTable(err)) return;
      throw err;
    }
  }

  async search(
    kbId: string,
    queryVec: Float32Array,
    topK: number,
    visibleDocIds?: ReadonlySet<string>
  ): Promise<SearchResult[]> {
    // 权限集合为空时直接短路：无需查库，也避免拼接空数组占位符。
    if (visibleDocIds && visibleDocIds.size === 0) return [];
    const db = await this.db();
    if (!db) return [];

    try {
      await ensureSchema(db, queryVec.length);

      // Cosine distance via pgvector <=> operator (1 - cosine_similarity).
      // 权限条件下推进 SQL WHERE（参数化 text[]），在 ORDER BY/LIMIT 之前过滤，
      // 不可见文档既不占 topK 名额也不回传正文。
      const filterSql =
        visibleDocIds !== undefined ? " AND doc_id = ANY($4::text[])" : "";
      const params: unknown[] = [kbId, toPgVector(queryVec), topK];
      if (visibleDocIds !== undefined) params.push(Array.from(visibleDocIds));
      const rows = await db.$queryRawUnsafe<PgChunkRow[]>(
        `SELECT doc_id, doc_name, chunk_index, text,
                1 - (embedding <=> $2::vector) AS similarity
         FROM kb_chunks
         WHERE kb_id = $1${filterSql}
         ORDER BY embedding <=> $2::vector
         LIMIT $3`,
        ...params
      );

      return rows.map((r) => ({
        docId: r.doc_id,
        docName: r.doc_name,
        chunkIndex: r.chunk_index,
        text: r.text,
        score: r.similarity,
      }));
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      if (isDimMismatch(err)) {
        warnOnce(
          "dim-mismatch",
          "[rag] query embedding dimension differs from the indexed column; returning no matches"
        );
        return [];
      }
      throw err;
    }
  }

  async chunkCount(kbId: string): Promise<number> {
    const db = await this.db();
    if (!db) return 0;
    try {
      const rows = await db.$queryRawUnsafe<{ count: number }[]>(
        `SELECT COUNT(*)::int AS count FROM kb_chunks WHERE kb_id = $1`,
        kbId
      );
      return rows[0]?.count ?? 0;
    } catch (err) {
      if (isUndefinedTable(err)) return 0;
      throw err;
    }
  }
}
