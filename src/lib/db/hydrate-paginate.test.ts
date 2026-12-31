import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchAllByKeyset, hydrateBatchSize, hydrateConcurrency, hydrateIndexConcurrency,
  hydrateRetryBackoffMs, runPool,
} from "./hydrate/paginate";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("hydrate env tunables", () => {
  it("defaults, clamps and falls back on invalid values", () => {
    expect(hydrateBatchSize()).toBe(1000);
    expect(hydrateConcurrency()).toBe(4);
    expect(hydrateIndexConcurrency()).toBe(8);
    expect(hydrateRetryBackoffMs()).toBe(10_000);

    vi.stubEnv("HYDRATE_BATCH_SIZE", "25");
    vi.stubEnv("HYDRATE_CONCURRENCY", "99");
    vi.stubEnv("HYDRATE_INDEX_CONCURRENCY", "3");
    vi.stubEnv("HYDRATE_RETRY_BACKOFF_MS", "500");
    expect(hydrateBatchSize()).toBe(25);
    expect(hydrateConcurrency()).toBe(16); // cap
    expect(hydrateIndexConcurrency()).toBe(3);
    expect(hydrateRetryBackoffMs()).toBe(500);

    vi.stubEnv("HYDRATE_BATCH_SIZE", "0");
    vi.stubEnv("HYDRATE_CONCURRENCY", "abc");
    vi.stubEnv("HYDRATE_RETRY_BACKOFF_MS", "-5");
    expect(hydrateBatchSize()).toBe(1000);
    expect(hydrateConcurrency()).toBe(4);
    expect(hydrateRetryBackoffMs()).toBe(10_000);
  });
});

describe("runPool", () => {
  it("respects concurrency limit and runs all items", async () => {
    let active = 0;
    let peak = 0;
    const done: number[] = [];
    await runPool([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      done.push(n);
    });
    expect(peak).toBe(2);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("stops scheduling after first failure, waits in-flight settle, then throws", async () => {
    const finished: string[] = [];
    let settledBeforeThrow = false;
    await expect(
      runPool([1, 2, 3, 4], 2, async (n) => {
        if (n === 1) {
          await new Promise((r) => setTimeout(r, 5));
          throw new Error("boom-1");
        }
        await new Promise((r) => setTimeout(r, 25));
        finished.push(`item-${n}`);
      })
    ).rejects.toThrow("boom-1").finally(() => {
      settledBeforeThrow = true;
    });
    expect(settledBeforeThrow).toBe(true);
    // Item 2 was already in flight and must have settled before runPool rejected.
    expect(finished).toContain("item-2");
    expect(finished).not.toContain("item-4");
  });

  it("no-ops on empty input and clamps concurrency < 1", async () => {
    await expect(runPool([], 0, async () => {})).resolves.toBeUndefined();
    let ran = 0;
    await runPool(["a"], 0, async () => { ran++; });
    expect(ran).toBe(1);
  });
});

describe("fetchAllByKeyset", () => {
  it("pages with keyset cursor until last short page and delivers each row once", async () => {
    const all = Array.from({ length: 7 }, (_, i) => ({ id: `r${i + 1}`, v: i }));
    const calls: Array<Record<string, unknown>> = [];
    const findMany = vi.fn(async (args: Record<string, unknown>) => {
      calls.push(args);
      const where = args.where as { id?: { gt?: string } };
      const filtered = all.filter((r) => !where.id?.gt || r.id > where.id.gt);
      return filtered.slice(0, args.take as number);
    });
    const batches: string[][] = [];
    const total = await fetchAllByKeyset(findMany, {
      batchSize: 3,
      onBatch: (rows) => { batches.push(rows.map((r) => r.id)); },
    });
    expect(total).toBe(7);
    expect(batches).toEqual([["r1", "r2", "r3"], ["r4", "r5", "r6"], ["r7"]]);
    expect(calls[0]).toMatchObject({ where: {}, orderBy: { id: "asc" }, take: 3 });
    expect(calls[1].where).toEqual({ id: { gt: "r3" } });
    expect(calls[2].where).toEqual({ id: { gt: "r6" } });
  });

  it("merges base where filter and supports custom keyField", async () => {
    const findMany = vi.fn(async (_args: Record<string, unknown>) => [{ userId: "u2", extra: 1 }]);
    const seen: string[] = [];
    const total = await fetchAllByKeyset(findMany, {
      batchSize: 10,
      keyField: "userId",
      where: { active: true },
      onBatch: (rows) => { for (const r of rows) seen.push(r.userId); },
    });
    expect(total).toBe(1);
    expect(seen).toEqual(["u2"]);
    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { active: true } });
  });

  it("does not infinite-loop or duplicate when a mock ignores args", async () => {
    const findMany = vi.fn(async (_args: Record<string, unknown>) => [{ id: "a" }, { id: "b" }, { id: "c" }]);
    const seen: string[] = [];
    const total = await fetchAllByKeyset(findMany, {
      batchSize: 2,
      onBatch: (rows) => { for (const r of rows) seen.push(r.id); },
    });
    expect(seen).toEqual(["a", "b", "c"]);
    expect(total).toBe(3);
    expect(findMany.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("handles empty result and rows lacking the cursor key", async () => {
    const emptyFn = vi.fn(async (_args: Record<string, unknown>) => []);
    expect(await fetchAllByKeyset(emptyFn, { onBatch: () => { throw new Error("unexpected"); } })).toBe(0);

    const noKey = vi.fn(async (_args: Record<string, unknown>) => [{ v: 1 }, { v: 2 }]);
    const seen: number[] = [];
    expect(await fetchAllByKeyset(noKey, { onBatch: (rows) => { for (const r of rows) seen.push(r.v); } })).toBe(2);
    expect(seen).toEqual([1, 2]);
  });
});
