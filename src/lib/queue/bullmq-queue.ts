// ---------------------------------------------------------------------------
// BullMQQueue - Redis-backed job queue for production multi-instance deploys.
//
// Requires:
//   1. REDIS_URL env var (e.g. redis://localhost:6379)
//   2. bullmq package installed (pnpm add bullmq ioredis)
//
// Features: persistence, retries, exponential backoff, dead-letter queue,
// concurrency control, event pub/sub for real-time progress.
// ---------------------------------------------------------------------------

import { queueMaxDepth, QueueBackpressureError } from "./interface";
import type {
  BulkEnqueueOutcome,
  JobQueue,
  JobType,
  JobHandler,
  JobResult,
  QueueStats,
} from "./interface";
import { log } from "@/lib/obs/log";

// BullMQ types (dynamic import - lazily loaded when REDIS_URL is set)
interface BullMQJobType {
  id: string;
  data: { type: JobType; payload: Record<string, unknown> };
  updateProgress(p: number): void;
  returnvalue: unknown;
  /** BullMQ exposes the state on the JOB, not on the queue (F16). */
  getState(): Promise<string>;
}
interface BullMQQueueType {
  add(name: string, data: unknown, opts?: unknown): Promise<BullMQJobType>;
  addBulk(jobs: Array<{ name: string; data: unknown; opts?: unknown }>): Promise<BullMQJobType[]>;
  getJob(id: string): Promise<BullMQJobType | null>;
  getJobCounts(...states: string[]): Promise<Record<string, number>>;
  /** ioredis/BullMQ 的「连接就绪」等待（批 3 启动探测用；mock 里可缺）。 */
  waitUntilReady?(): Promise<void>;
  close(): Promise<void>;
}
interface BullMQWorkerType {
  close(): Promise<void>;
  on(event: string, cb: (...args: unknown[]) => void): void;
}

type QueueModule = {
  Queue: new (name: string, opts: unknown) => BullMQQueueType;
  Worker: new (name: string, processor: (job: BullMQJobType) => Promise<unknown>, opts: unknown) => BullMQWorkerType;
};

/** Map a BullMQ job state onto our coarser status union (F16).
 *  BullMQ reports waiting / delayed / paused / prioritized /
 *  waiting-children / unknown - all of which are "not started yet" for us. */
function toQueueStatus(state: string): "queued" | "active" | "completed" | "failed" {
  if (state === "active") return "active";
  if (state === "completed") return "completed";
  if (state === "failed") return "failed";
  return "queued";
}

/** Fast jobs: doc-process / index-cleanup / webhook-deliver / email-send. */
const FAST_QUEUE_NAME = "knowledgeai-jobs";
/** Long-running LLM jobs get their own queue and worker so a slow agent run
 *  cannot occupy every slot and starve document processing (observed: three
 *  64-105s agent runs left an upload queued for ~5 minutes). */
const AGENT_QUEUE_NAME = "knowledgeai-agent-jobs";
const AGENT_JOB_TYPES: ReadonlySet<JobType> = new Set<JobType>(["agent-run"]);

function queueNameFor(type: JobType): string {
  return AGENT_JOB_TYPES.has(type) ? AGENT_QUEUE_NAME : FAST_QUEUE_NAME;
}

/** Positive integer env override, else the fallback. */
function concurrencyFrom(name: string, fallback: number): number {
  const parsed = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Start-up connection budget: a healthy Redis answers in ms, so this only
 *  ever cuts off a dead/unreachable one (批 3 worker self-healing). */
const QUEUE_START_TIMEOUT_MS = 10_000;

/** Bound a start-up await so an unreachable backend fails fast instead of
 *  leaving the process in an endless reconnect loop. */
function withStartTimeout<T>(p: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} 启动超时 (${QUEUE_START_TIMEOUT_MS}ms)`)), QUEUE_START_TIMEOUT_MS);
      // 不要因为探针定时器拖住 worker 退出
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
}

export class BullMQQueue implements JobQueue {
  /** One Queue per name - fast jobs and agent jobs are enqueued separately. */
  private queues = new Map<string, BullMQQueueType>();
  private workers: BullMQWorkerType[] = [];
  private handlers = new Map<JobType, JobHandler>();
  private mod: QueueModule | null = null;
  /** L-9: parsed once in ensureConnected(), reused by start() - was recomputed
   *  in two places and a third dead `this.connection` field stored the raw
   *  URL but was never read. */
  private parsedConnection: Record<string, unknown> | null = null;

  constructor(_redisUrl: string) {
    // L-9: the raw URL was stored but never used (ensureConnected parses
    // REDIS_URL directly); parameter kept for API stability.
  }

  private async ensureConnected(): Promise<QueueModule> {
    if (this.mod && this.queues.size > 0) return this.mod;
    try {
      const bullmq = await import("bullmq");
      this.mod = bullmq as unknown as QueueModule;
      this.parsedConnection = this.parseRedisUrl(process.env.REDIS_URL!);
      for (const name of [FAST_QUEUE_NAME, AGENT_QUEUE_NAME]) {
        this.queues.set(name, new this.mod.Queue(name, { connection: this.parsedConnection }));
      }
      return this.mod;
    } catch {
      throw new Error("bullmq/ioredis load failed - verify dependencies are installed (pnpm install)");
    }
  }

  private parseRedisUrl(url: string): Record<string, unknown> {
    try {
      const u = new URL(url);
      return {
        host: u.hostname,
        port: parseInt(u.port || "6379", 10),
        password: u.password || undefined,
        username: u.username || undefined,
      };
    } catch {
      return { url };
    }
  }

  async enqueue(type: JobType, payload: Record<string, unknown>): Promise<string> {
    await this.ensureConnected();
    const queue = this.queues.get(queueNameFor(type));
    if (!queue) throw new Error("queue not connected");
    // X5/X6 backpressure: cap the waiting backlog (one extra Redis round trip
    // per enqueue) so producers get a retryable signal instead of growing
    // Redis + worker memory without bound. Soft cap under concurrency: two
    // roughly simultaneous enqueues can overshoot by one - acceptable.
    const maxDepth = queueMaxDepth();
    const counts = await queue.getJobCounts("waiting", "delayed");
    const depth = (counts.waiting ?? 0) + (counts.delayed ?? 0);
    if (depth >= maxDepth) throw new QueueBackpressureError(depth, maxDepth);
    // P1: idempotency - one queue job per task/document while it is alive.
    // BullMQ job ids must not contain ':' (Redis key separator).
    const payloadId = typeof payload.taskId === "string"
      ? payload.taskId
      : typeof payload.docId === "string" ? payload.docId : undefined;
    const jobId = payloadId ? `${type}-${payloadId}`.replace(/:/g, "-") : undefined;
    const job = await queue.add(type, { type, payload }, {
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 300, count: 100 },
      removeOnFail: { age: 300, count: 100 },
      ...(jobId ? { jobId } : {}),
    });
    return job.id;
  }

  /**
   * 批量入队：一次 counts 检查拿剩余容量，剩余部分一次 addBulk 写入
   * （逐项 enqueue 会是 N 次 Redis 往返），超出容量的项带背压原因返回。
   */
  async enqueueBulk(
    type: JobType,
    payloads: Array<Record<string, unknown>>
  ): Promise<BulkEnqueueOutcome> {
    await this.ensureConnected();
    const queue = this.queues.get(queueNameFor(type));
    if (!queue) throw new Error("queue not connected");
    const maxDepth = queueMaxDepth();
    const counts = await queue.getJobCounts("waiting", "delayed");
    const depth = (counts.waiting ?? 0) + (counts.delayed ?? 0);
    const remaining = Math.max(0, maxDepth - depth);

    const outcome: BulkEnqueueOutcome = { ids: [], failures: [] };
    const usable = payloads.slice(0, remaining);
    payloads.slice(remaining).forEach((_, i) => {
      outcome.failures.push({ index: remaining + i, error: `队列积压已达上限（${depth}/${maxDepth}）` });
    });
    if (usable.length === 0) return outcome;

    const jobs = usable.map((payload) => {
      const payloadId =
        typeof payload.taskId === "string"
          ? payload.taskId
          : typeof payload.docId === "string"
            ? payload.docId
            : undefined;
      const jobId = payloadId ? `${type}-${payloadId}`.replace(/:/g, "-") : undefined;
      return {
        name: type,
        data: { type, payload },
        opts: {
          attempts: 3,
          backoff: { type: "exponential" as const, delay: 2000 },
          removeOnComplete: { age: 300, count: 100 },
          removeOnFail: { age: 300, count: 100 },
          ...(jobId ? { jobId } : {}),
        },
      };
    });
    const added = await queue.addBulk(jobs);
    added.forEach((job: BullMQJobType) => outcome.ids.push(String(job.id ?? "")));
    return outcome;
  }

  registerHandler(type: JobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  async getStats(): Promise<QueueStats[]> {
    await this.ensureConnected();
    const definitions = [
      { name: FAST_QUEUE_NAME, concurrency: concurrencyFrom("QUEUE_CONCURRENCY", 3) },
      { name: AGENT_QUEUE_NAME, concurrency: concurrencyFrom("QUEUE_AGENT_CONCURRENCY", 1) },
    ];
    return Promise.all(
      definitions.map(async ({ name, concurrency }) => {
        const queue = this.queues.get(name);
        if (!queue) throw new Error(`queue not connected: ${name}`);
        const raw = await queue.getJobCounts("waiting", "active", "delayed", "completed", "failed");
        return {
          name,
          concurrency,
          counts: {
            waiting: raw.waiting ?? 0,
            active: raw.active ?? 0,
            delayed: raw.delayed ?? 0,
            completed: raw.completed ?? 0,
            failed: raw.failed ?? 0,
          },
        };
      })
    );
  }

  async getJob(jobId: string) {
    await this.ensureConnected();
    for (const queue of this.queues.values()) {
      const job = await queue.getJob(jobId);
      if (!job) continue;
      // F16: `queue.getJobState(id)` does not exist in BullMQ, so the optional
      // call always returned undefined and every job reported status "queued"
      // - a finished job looked permanently pending in the status endpoint.
      // The state lives on the job itself.
      const state = await job.getState();
      const status = toQueueStatus(state);
      return {
        status,
        result: job.returnvalue as JobResult | undefined,
      };
    }
    return null;
  }

  async start(): Promise<void> {
    // 批 3：连接失败必须向上抛。原实现只打一行日志就吞掉，进程继续活着 =>
    // 队列无人消费、容器却 healthy。worker.ts / startQueue() 的调用方把
    // rejection 转成非 0 退出，交给 restart 策略自愈。
    await this.ensureConnected();
    // ensureConnected 只是 new 出 Queue（ioredis 懒连接），Redis 不可达时它不抛错，
    // 进程会"启动成功"然后无限重连。显式等到连接就绪并加超时，把「Redis 不可达」
    // 变成确定的启动失败，而不是一个 healthy 的空转进程。
    await withStartTimeout(
      Promise.all([...this.queues.values()].map((q) => q.waitUntilReady?.() ?? Promise.resolve())),
      "Redis 连接"
    );
    const process = async (job: BullMQJobType) => {
      const handler = this.handlers.get(job.data.type);
      if (!handler) throw new Error(`No handler for: ${job.data.type}`);
      const result = await handler(job.data.payload);
      if (!result.ok) throw new Error(result.error || "Job failed");
      return result;
    };
    const fastConcurrency = concurrencyFrom("QUEUE_CONCURRENCY", 3);
    const agentConcurrency = concurrencyFrom("QUEUE_AGENT_CONCURRENCY", 1);
    for (const [name, concurrency] of [
      [FAST_QUEUE_NAME, fastConcurrency],
      [AGENT_QUEUE_NAME, agentConcurrency],
    ] as const) {
      const worker = new this.mod!.Worker(name, process, {
        connection: this.parsedConnection,
        concurrency,
      });
      worker.on("failed", (_job: unknown, err: unknown) => {
        log.error({ err }, "[queue] job failed");
      });
      this.workers.push(worker);
    }
    log.info(
      { queue: FAST_QUEUE_NAME, concurrency: fastConcurrency, agentQueue: AGENT_QUEUE_NAME, agentConcurrency },
      "[queue] BullMQ workers started"
    );
  }

  async stop(): Promise<void> {
    for (const worker of this.workers) await worker.close().catch(() => {});
    for (const queue of this.queues.values()) await queue.close().catch(() => {});
    this.workers = [];
    this.queues.clear();
  }
}
