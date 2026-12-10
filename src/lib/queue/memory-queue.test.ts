// Queue observability: the in-process backend must expose the same bounded
// waiting/active/delayed/terminal snapshot shape as the Redis backend.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryQueue } from "./memory-queue";
import { QueueBackpressureError } from "./interface";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("MemoryQueue idempotency", () => {
  it("reuses a live job for the same task/document id", async () => {
    const queue = new MemoryQueue();
    let release!: (r: { ok: boolean }) => void;
    queue.registerHandler("doc-process", () =>
      new Promise((resolve) => {
        release = resolve;
      })
    );

    const first = await queue.enqueue("doc-process", { docId: "doc_1" });
    await tick();
    const duplicate = await queue.enqueue("doc-process", { docId: "doc_1" });
    const other = await queue.enqueue("doc-process", { docId: "doc_2" });

    expect(duplicate).toBe(first);
    expect(other).not.toBe(first);

    release({ ok: true });
    await tick();
  });
});

describe("MemoryQueue terminal-job trimming", () => {
  it("evicts only the oldest excess terminal jobs", () => {
    const queue = new MemoryQueue();
    const jobs = (queue as unknown as { jobs: Map<string, unknown> }).jobs;
    for (let i = 0; i < 120; i++) {
      jobs.set(`j${i}`, {
        id: `j${i}`,
        type: "doc-process",
        payload: {},
        status: "completed",
        createdAt: i,
        attempts: 1,
        maxAttempts: 3,
      });
    }

    (queue as unknown as { trimJobs: () => void }).trimJobs();

    expect(jobs.size).toBe(100);
    // P1: the old slice(excess) deleted almost everything; only j0..j19 go.
    expect(jobs.has("j0")).toBe(false);
    expect(jobs.has("j19")).toBe(false);
    expect(jobs.has("j20")).toBe(true);
    expect(jobs.has("j119")).toBe(true);
  });
});

describe("MemoryQueue stats", () => {
  it("reports active, waiting and concurrency while saturated", async () => {
    const queue = new MemoryQueue();
    const releases: Array<() => void> = [];
    queue.registerHandler("doc-process", (payload) => {
      if (payload.docId === "4") return Promise.resolve({ ok: true });
      return new Promise((resolve) => {
        releases.push(() => resolve({ ok: true }));
      });
    });

    await queue.enqueue("doc-process", { docId: "1" });
    await queue.enqueue("doc-process", { docId: "2" });
    await queue.enqueue("doc-process", { docId: "3" });
    await queue.enqueue("doc-process", { docId: "4" });

    await expect(queue.getStats()).resolves.toEqual([
      {
        name: "memory",
        concurrency: 3,
        counts: { waiting: 1, active: 3, delayed: 0, completed: 0, failed: 0 },
      },
    ]);

    for (const release of releases) release();
    await tick();
    await queue.stop();
  });

  it("reports completed and delayed retry jobs", async () => {
    const queue = new MemoryQueue();
    queue.registerHandler("doc-process", async () => ({ ok: true }));
    await queue.enqueue("doc-process", { docId: "ok" });
    await vi.waitFor(async () => {
      const stats = await queue.getStats();
      expect(stats[0].counts.completed).toBe(1);
    });

    queue.registerHandler("index-cleanup", async () => ({ ok: false, error: "bad" }));
    await queue.enqueue("index-cleanup", {});
    await vi.waitFor(async () => {
      const stats = await queue.getStats();
      expect(stats[0].counts.delayed).toBe(1);
      expect(stats[0].counts.failed).toBe(0);
    });

    await queue.stop();
  });

  it("counts missing handlers as failed immediately", async () => {
    const queue = new MemoryQueue();
    await queue.enqueue("webhook-deliver", { subscriptionId: "s1" });

    await expect(queue.getStats()).resolves.toEqual([
      {
        name: "memory",
        concurrency: 3,
        counts: { waiting: 0, active: 0, delayed: 0, completed: 0, failed: 1 },
      },
    ]);
  });

  it("rejects new jobs once the backlog hits QUEUE_MAX_DEPTH (X5/X6 backpressure)", async () => {
    vi.stubEnv("QUEUE_MAX_DEPTH", "2");
    const queue = new MemoryQueue();
    const releases: Array<() => void> = [];
    queue.registerHandler("doc-process", () =>
      new Promise((resolve) => {
        releases.push(() => resolve({ ok: true }));
      })
    );

    // 3 slots occupied (concurrency 3), then fill the 2-deep backlog.
    await queue.enqueue("doc-process", { docId: "a" });
    await queue.enqueue("doc-process", { docId: "b" });
    await queue.enqueue("doc-process", { docId: "c" });
    await queue.enqueue("doc-process", { docId: "d" });
    await queue.enqueue("doc-process", { docId: "e" });

    await expect(queue.enqueue("doc-process", { docId: "f" })).rejects.toThrow(
      QueueBackpressureError
    );
    await expect(queue.enqueue("doc-process", { docId: "g" })).rejects.toMatchObject({
      code: "queue_full",
    });

    for (const release of releases) release();
    await queue.stop();
  });
});

describe("MemoryQueue 重试与死信", () => {
  it("指数退避重试，耗尽 maxAttempts 后进入死信（fake timers，不真实等待）", async () => {
    vi.useFakeTimers();
    const queue = new MemoryQueue();
    try {
      let attempts = 0;
      queue.registerHandler("index-cleanup", async () => {
        attempts += 1;
        return { ok: false, error: "boom" };
      });

      await queue.enqueue("index-cleanup", {});
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      // 第 1 次失败 → 排队等退避（delayed），不是直接失败
      expect((await queue.getStats())[0].counts).toMatchObject({ delayed: 1, failed: 0 });

      // backoff(1) = 2s
      await vi.advanceTimersByTimeAsync(2000);
      expect(attempts).toBe(2);

      // backoff(2) = 4s
      await vi.advanceTimersByTimeAsync(4000);
      expect(attempts).toBe(3);

      // 第 3 次失败达到上限 → 死信（failed），不再排重试
      expect((await queue.getStats())[0].counts).toMatchObject({ delayed: 0, failed: 1 });
      const jobId = [...(queue as unknown as { jobs: Map<string, { id: string }> }).jobs.keys()][0];
      await expect(queue.getJob(jobId)).resolves.toMatchObject({
        status: "failed",
        result: { ok: false, error: "boom" },
      });
    } finally {
      vi.useRealTimers();
      await queue.stop();
    }
  });

  it("抛异常同样走重试，且非 Error 的抛出用兜底文案", async () => {
    vi.useFakeTimers();
    const queue = new MemoryQueue();
    try {
      let attempts = 0;
      queue.registerHandler("doc-process", async () => {
        attempts += 1;
        return Promise.reject("字符串异常");
      });

      await queue.enqueue("doc-process", { docId: "doc_throw" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(4000);

      expect(attempts).toBe(3);
      expect((await queue.getStats())[0].counts.failed).toBe(1);
    } finally {
      vi.useRealTimers();
      await queue.stop();
    }
  });
});

describe("MemoryQueue.enqueueBulk", () => {
  it("批量入队并逐项返回 job id（失败项带下标）", async () => {
    const queue = new MemoryQueue();
    const done: string[] = [];
    queue.registerHandler("doc-process", async ({ docId }: Record<string, unknown>) => {
      done.push(String(docId));
      return { ok: true };
    });

    const outcome = await queue.enqueueBulk("doc-process", [
      { docId: "b1" },
      { docId: "b2" },
      { docId: "b3" },
    ]);

    expect(outcome.ids).toHaveLength(3);
    expect(outcome.failures).toEqual([]);
    expect(new Set(outcome.ids).size).toBe(3); // 互不重复
    await tick();
    await tick();
    expect(done.sort()).toEqual(["b1", "b2", "b3"]);
  });

  it("背压时短路：剩余容量 0 的项全部带原因失败", async () => {
    vi.stubEnv("QUEUE_MAX_DEPTH", "2");
    const queue = new MemoryQueue();
    const releases: Array<() => void> = [];
    queue.registerHandler("doc-process", () =>
      new Promise((resolve) => {
        releases.push(() => resolve({ ok: true }));
      })
    );

    // 与单条入队同口径：并发 3 个 active + 2 个 queued 即触顶
    for (const docId of ["a", "b", "c", "d", "e"]) {
      await queue.enqueue("doc-process", { docId });
    }

    const outcome = await queue.enqueueBulk("doc-process", [
      { docId: "p1" },
      { docId: "p2" },
    ]);

    expect(outcome.ids).toHaveLength(0);
    expect(outcome.failures.map((f) => f.index)).toEqual([0, 1]);
    expect(outcome.failures[0].error).toContain("积压");

    for (const release of releases) release();
    await tick();
  });
});
