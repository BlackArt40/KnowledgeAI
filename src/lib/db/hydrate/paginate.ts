// Keyset pagination + bounded async pool helpers for boot hydration (P1-2).
//
// Keyset cursor (`id > lastId`, `orderBy: { id: "asc" }`, `take: batchSize`)
// keeps deep pages O(log n) index seeks instead of OFFSET's O(offset) scan, and
// stable `id` order avoids skipping/duplicating rows while rows update during
// load. Domain read paths re-sort on output (listKbs/listDocuments/listTasks),
// so hydration insertion order does not affect API ordering.

function positiveIntEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/** HYDRATE_BATCH_SIZE (default 1000, cap 10000). */
export function hydrateBatchSize(): number {
  return positiveIntEnv("HYDRATE_BATCH_SIZE", 1000, 10_000);
}

/** HYDRATE_CONCURRENCY (default 4; pg pool default max is 10 — see docs). */
export function hydrateConcurrency(): number {
  return positiveIntEnv("HYDRATE_CONCURRENCY", 4, 16);
}

/** HYDRATE_INDEX_CONCURRENCY (default 8). */
export function hydrateIndexConcurrency(): number {
  return positiveIntEnv("HYDRATE_INDEX_CONCURRENCY", 8, 64);
}

/** HYDRATE_RETRY_BACKOFF_MS (default 10000ms): failed hydration stays 503 until this elapses. */
export function hydrateRetryBackoffMs(): number {
  return positiveIntEnv("HYDRATE_RETRY_BACKOFF_MS", 10_000, 600_000);
}

/**
 * Run async tasks with at most `concurrency` in flight. On first failure, stop
 * scheduling new tasks, wait for already-started tasks to settle, then throw
 * the first error (so callers can safely reset stores without racing writes).
 */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let nextIndex = 0;
  let stopped = false;
  let firstError: unknown;
  let hasError = false;

  const runner = async (): Promise<void> => {
    while (!stopped) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx], idx);
      } catch (err) {
        if (!stopped) {
          firstError = err;
          hasError = true;
          stopped = true;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  if (hasError) throw firstError;
}

export interface KeysetPageOptions {
  /** Override HYDRATE_BATCH_SIZE for this call. */
  batchSize?: number;
  /** Base Prisma `where` filter (combined with keyset cursor). */
  where?: Record<string, unknown>;
  /** Unique sortable cursor column (default `"id"`; e.g. `"userId"`). */
  keyField?: string;
}

/**
 * Page a Prisma `findMany` delegate by keyset cursor and feed batches to
 * `onBatch`, returning total rows delivered.
 *
 * Dedupe via `seenKeys` also protects against non-cooperating test mocks that
 * return the whole table ignoring `take`/`where` (never loops forever).
 */
export async function fetchAllByKeyset<T>(
  findMany: (args: Record<string, unknown>) => PromiseLike<T[]>,
  options: KeysetPageOptions & { onBatch: (rows: NoInfer<T>[]) => void | Promise<void> }
): Promise<number> {
  const keyField = options.keyField ?? "id";
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? hydrateBatchSize()));
  const seenKeys = new Set<unknown>();
  let cursor: unknown;
  let total = 0;

  for (;;) {
    const where: Record<string, unknown> = { ...(options.where ?? {}) };
    if (cursor !== undefined) where[keyField] = { gt: cursor };
    const rows = await findMany({
      where,
      orderBy: { [keyField]: "asc" },
      take: batchSize,
    });
    if (!rows || rows.length === 0) break;

    const fresh: T[] = [];
    for (const row of rows) {
      const key = (row as Record<string, unknown>)[keyField];
      if (key !== undefined) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      fresh.push(row);
    }
    if (fresh.length === 0) break;

    await options.onBatch(fresh);
    total += fresh.length;

    if (rows.length < batchSize) break;
    const nextCursor = (rows[rows.length - 1] as Record<string, unknown>)[keyField];
    if (nextCursor === undefined || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return total;
}
