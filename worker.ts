// ---------------------------------------------------------------------------
// Worker process entrypoint.
//
// Runs the background job queue consumer as a standalone process, separate
// from the Next.js web server. Started by `docker-compose.yml`'s worker
// service via `node worker.mjs`.
//
// Responsibilities:
//   1. Connect to Redis (REDIS_URL must be set).
//   2. Register all job handlers (doc-process, agent-run, index-cleanup).
//   3. Start consuming jobs from the BullMQ queue.
//   4. Keep the process alive until SIGTERM/SIGINT.
//
// In memory mode (no REDIS_URL) this process is unnecessary -- the web
// process runs an in-process MemoryQueue via instrumentation.ts. But this
// entrypoint still works: it logs a warning and exits, since there's no
// Redis queue to consume from.
// ---------------------------------------------------------------------------

import { startQueue, stopQueue, isQueueExternal } from "@/lib/queue";
import { recoverInterruptedJobs } from "@/lib/queue/recovery";
import { requiresExternalDeps } from "./src/lib/health/deps";
import { log } from "./src/lib/obs/log";

async function main() {
  // P0-2 fail-fast, same rationale as instrumentation-node.ts: the worker
  // signs webhook HMACs / audit entries with AUTH_SECRET in production.
  if (process.env.NODE_ENV === "production" && !process.env.AUTH_SECRET) {
    log.error("[worker] AUTH_SECRET 未配置：生产环境拒绝启动");
    process.exit(1);
  }

  if (!isQueueExternal()) {
    // 批 3：生产缺 REDIS_URL 时不再「warn 后 exit 0」——那会让 compose /
    // blue-green 看到一个正常退出的 worker，任务实际无人消费。非 0 退出 +
    // restart 策略把这个坏配置暴露成重启循环，而不是静默丢任务。
    if (requiresExternalDeps()) {
      log.error("[worker] REDIS_URL 未配置：生产环境拒绝启动（独立 worker 只消费 BullMQ 队列）");
      process.exit(1);
    }
    log.warn("[worker] REDIS_URL not set. Worker process is only useful with BullMQ (Redis). Exiting.");
    process.exit(0);
  }

  // P1: explicit single-consumer role. With QUEUE_CONSUMER=web the web
  // process owns consumption, so this standalone worker must not double up.
  if ((process.env.QUEUE_CONSUMER ?? "").toLowerCase() === "web") {
    log.info("[worker] QUEUE_CONSUMER=web - consumer runs in the web process. Exiting.");
    process.exit(0);
  }

  log.info("[worker] Starting background queue worker...");
  // 批 3：启动失败（Redis 不可达 / bullmq 加载失败）由下面的 main().catch
  // 转成非 0 退出，restart 策略负责重试——不会再有「进程空转、队列没人消费」。
  await startQueue();
  // BullMQ persists its own jobs; recovery is a no-op in Redis mode.
  void recoverInterruptedJobs().catch((err) => log.error({ err }, "[worker] queue recovery failed"));
  log.info("[worker] Worker ready, waiting for jobs.");

  const shutdown = async (sig: string) => {
    log.info(`[worker] Received ${sig}, shutting down...`);
    try {
      await stopQueue();
    } catch (err) {
      log.error({ err }, "[worker] Error during shutdown");
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  log.fatal({ err }, "[worker] Fatal startup error");
  process.exit(1);
});
