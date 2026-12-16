
// ---------------------------------------------------------------------------
// Node.js-only instrumentation entrypoint.
//
// Imported by instrumentation.ts only when NEXT_RUNTIME === "nodejs". Keeps
// process.on / process.exit and the queue/storage imports out of the
// Edge-compiled variant of instrumentation.ts (see the header there).
// ---------------------------------------------------------------------------

import { startQueue, stopQueue } from "@/lib/queue";
import { recoverInterruptedJobs } from "@/lib/queue/recovery";
import { missingRequiredDeps, requiresExternalDeps } from "@/lib/health/deps";
import { log } from "./src/lib/obs/log";

// P0-2 fail-fast: getAuthSecret() skips its throw during `next build`, so
// production boot must assert the secret here - before any queue job can
// sign / encrypt with the hardcoded dev fallback.
if (process.env.NODE_ENV === "production" && !process.env.AUTH_SECRET) {
  log.error("[instrumentation] AUTH_SECRET 未配置：生产环境拒绝启动");
  throw new Error(
    "AUTH_SECRET 未配置：生产环境拒绝启动（JWT 签名 / AES 加密 / 审计 HMAC 共用该密钥，缺省回退硬编码密钥可导致任意账号伪造与敏感数据解密）"
  );
}

// 批 3 fail-fast: 生产不再静默降级到内存 store / 进程内队列。缺 DATABASE_URL
// 会让写穿持久化整条失效（重启即丢），缺 REDIS_URL 会让独立 worker 空转退出
// （任务无人消费）——两种情况下进程都还活着，容器却已经退化，只能靠人肉发现。
// 演示 / e2e / CI 的一次性实例用 KAI_ALLOW_MEMORY_STORE=1 显式放行。
if (requiresExternalDeps()) {
  const missing = missingRequiredDeps();
  if (missing.length > 0) {
    log.error({ missing }, "[instrumentation] 必需的依赖未配置：生产环境拒绝启动");
    throw new Error(
      `必需的环境变量未配置：生产环境拒绝启动（缺失: ${missing.join(", ")}；` +
        "内存 store / 进程内队列只允许在显式设置 KAI_ALLOW_MEMORY_STORE=1 的演示实例中使用）"
    );
  }
}

// P1: with Redis a separate worker process owns consumption. Starting a
// consumer here too doubles concurrency and lets long jobs run in the web
// process. Memory mode has no other process, so it consumes in-process.
// QUEUE_CONSUMER=web forces web consumption for single-process Redis setups.
// P2: blank string (copied from .env.example) counts as unset - auto-select.
const externalQueue = !!process.env.REDIS_URL;
const configuredRole = (process.env.QUEUE_CONSUMER ?? "").trim();
const consumerRole = (configuredRole || (externalQueue ? "worker" : "web")).toLowerCase();
if (consumerRole === "web") {
  log.info("[instrumentation] Starting background queue worker (in-process)...");
  // 批 3：启动失败不再只留一行日志——/api/health/ready 会因此 degraded（503），
  // 部署门禁（compose / blue-green）据此拒绝切流量。
  void startQueue().catch((err) => log.error({ err }, "[instrumentation] queue start failed - readiness reports degraded"));
  void recoverInterruptedJobs().catch((err) => log.error({ err }, "[instrumentation] queue recovery failed"));
} else {
  log.info("[instrumentation] Queue consumer delegated to worker process (QUEUE_CONSUMER=worker).");
}

const shutdown = async () => {
  log.info("[instrumentation] Shutting down queue worker...");
  try {
    await stopQueue();
  } catch {
    // ignore -- best-effort cleanup
  }
  process.exit(0);
};

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
