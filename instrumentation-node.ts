
// ---------------------------------------------------------------------------
// Node.js-only instrumentation entrypoint.
//
// Imported by instrumentation.ts only when NEXT_RUNTIME === "nodejs". Keeps
// process.on / process.exit and the queue/storage imports out of the
// Edge-compiled variant of instrumentation.ts (see the header there).
// ---------------------------------------------------------------------------

import { startQueue, stopQueue } from "@/lib/queue";
import { recoverInterruptedJobs } from "@/lib/queue/recovery";
import { log } from "./src/lib/observability/log";
import { assertNoProductionDemoUsers } from "@/lib/security/seed-guard";
import { startBackgroundHydration } from "@/lib/db/hydrate";

// P0-2 fail-fast: getAuthSecret() skips its throw during `next build`, so
// production boot must assert the secret here - before any queue job can
// sign / encrypt with the hardcoded dev fallback.
if (process.env.NODE_ENV === "production" && !process.env.AUTH_SECRET) {
  log.error("[instrumentation] AUTH_SECRET 未配置：生产环境拒绝启动");
  throw new Error(
    "AUTH_SECRET 未配置：生产环境拒绝启动（JWT 签名 / AES 加密 / 审计 HMAC 共用该密钥，缺省回退硬编码密钥可导致任意账号伪造与敏感数据解密）"
  );
}

// P0-9 fail-fast: refuse production boot against a DB that still carries the
// publicly-known demo accounts (unless explicitly exempted). No-op without DB.
await assertNoProductionDemoUsers();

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
  startQueue();
  void recoverInterruptedJobs().catch((err) => log.error({ err }, "[instrumentation] queue recovery failed"));
} else {
  log.info("[instrumentation] Queue consumer delegated to worker process (QUEUE_CONSUMER=worker).");
}

// P1-2: warm in-memory stores from DB in the background at server startup so
// readiness turns 200 without blocking request threads (and proxy/readiness
// also kick it lazily). Never during `next build` or Vitest.
if (process.env.NEXT_PHASE !== "phase-production-build" && process.env.VITEST !== "true") {
  startBackgroundHydration();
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
