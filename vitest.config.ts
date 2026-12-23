// P6-3 → batch 1: Vitest config - unit tests for the whole `src/lib` surface.
//
// Coverage scope used to be rag/auth/billing/team only, so the largest modules
// (db 3.3k LOC, agent 2.2k, queue 1.5k) were invisible. It now covers every
// module under src/lib with a **ratchet** threshold per directory: each value
// is the measured baseline (2026-11-06, 111 files / 730 tests) minus a 2-point
// margin. CI stays green on the current state and can only move up; never lower
// a number to make a build pass.
//
// P0 (auth / billing / team / workspace / api-keys / rag / observability-redact) is at its
// ≥85 target. P1 (db / queue / agent / chat / kb / security / storage / upload /
// collab / webhooks / realtime / llm / health / admin / notifications /
// integrations / knowledge-graph / models) sits on its baseline floor and is raised to ≥70
// on its measured baseline floor (a ratchet: raise as tests land, never lower).
// P2 (external / email / voice / validation / openapi / observability) is statistics-only.
//
// Tests for the isomorphic package live next to their source under
// packages/shared/** and run here as well; coverage only counts src/lib.
//
// Excluded on purpose (each needs a live service or has no runtime code):
//   - rag/vector-index-interface.ts    interface only (backends are memory/pgvector)
//   - rag/types.ts, team/types.ts     type-only modules
//   - every *.test.ts                 the probes themselves
// OCR (rag/ocr.ts) is included in coverage: its branching/fallback logic is
// unit-tested with mocked tesseract/pdfjs in ocr.test.ts; the real tesseract
// integration stays environment-gated in the test-parser smoke script.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));

/** Ratchet floor: baseline minus 2 points. */
const floor = (lines: number, statements: number, functions: number, branches: number) => ({
  lines,
  statements,
  functions,
  branches,
});

export default defineConfig({
  resolve: {
    alias: { "@": srcDir, "@kai/shared": fileURLToPath(new URL("./packages/shared/src", import.meta.url)) },
  },
  test: {
    environment: "node",
    // 单元测试与部署环境隔离：按 `.env.example` 清空本机 `.env.local` 注入的变量，
    // 否则本地与 CI 会走进不同代码分支（详见 vitest.setup.ts）。
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/lib/**/*.test.ts", "packages/shared/**/*.test.ts"],
    // #169：forks 池每个测试文件一个进程，v8 覆盖率在 worker 之间合并时会丢
    // 分支数据（webhooks 71.79% vs 84.61%，分母都是 39）。threads 池的覆盖率
    // 由主线程统一收集，指标稳定；threads 下每个测试文件跑在独立 worker
    // 线程里（模块注册表互相隔离），文件级并行不会互踩 globalThis 状态。
    // ⚠️ fileParallelism 只对本地开（73s → 21s）：CI 并行下 v8 跨 worker 合并
    // 会丢分支数据（PR #193 实测 webhooks/store.ts 84.61% → 71.79% 击穿 81%
    // 子门禁，同一 commit 重跑即恢复；本地 3 轮仅 observability/metrics.ts 2 分支波动），
    // 违反「覆盖率门禁必须确定性」约束，CI 串行回到 threads 串行的稳定口径。
    fileParallelism: !process.env.CI,
    // #169：pool 必须是 threads——forks 池下 v8 覆盖率要在进程之间合并，CI 上
    // 约一半的运行会丢掉某个测试文件的分支数据（webhooks 71.79% vs 84.61%，
    // 分母都是 39）；threads 池由主线程统一收集，指标稳定。
    pool: "threads",
    // Cold-start fragility (engineering-assurance 2026-09-30, test debt #24):
    // the RAG suites use dynamic `await import()` of heavy deps (pdfjs-dist /
    // mammoth / xlsx) inside the test body, so on a cold transform cache a
    // single test can blow the 5s default and the whole suite goes red with a
    // timeout - not a logic failure (it always passed on a warm run). 30s is
    // well above the warm-run cost (<100ms) and only bites when something is
    // genuinely stuck.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/lib/**"],
      exclude: [
        "**/*.test.ts",
        "src/lib/rag/vector-index-interface.ts",
        "src/lib/rag/types.ts",
        "src/lib/team/types.ts",
      ],
      reporter: ["text", "text-summary", "json-summary", "json"],
      thresholds: {
        // Floors come from the LOWEST observed run (local + CI), minus 2-3:
        // some suites take timer/filesystem paths whose line count differs by
        // a few points between machines. The gate is here to catch real
        // regressions, not scheduler noise.
        // 2026-12-22：OCR mock 单测纳入统计后全局实测 82.41/79.65/85.07/70.16，
        // 各目录按实测减 2 统一 ratchet 抬升（只升不降）；全局取 floor(80, 77, 83, 68)。
        ...floor(80, 77, 83, 68),

        // ── P0: money / identity / tenant boundary / cited answers ────────
        "src/lib/auth/**": floor(96, 92, 96, 87),
        "src/lib/billing/**": floor(88, 86, 92, 73),
        "src/lib/team/**": floor(96, 92, 96, 84),
        "src/lib/workspace/**": floor(95, 92, 86, 85),
        "src/lib/api-keys/**": floor(96, 94, 98, 92),
        // 2026-12-22：ocr.ts 纳入统计（实测 91.02/89.12/94.48/80.03），
        // 按实测减 2 抬到 floor(89, 87, 92, 78)。
        "src/lib/rag/**": floor(89, 87, 92, 78),
        // PII in provider error bodies: redaction is a single 40-line module,
        // so it is held near-total instead of at the directory average.
        "src/lib/observability/redact.ts": floor(98, 98, 98, 98),

        // ── P1: availability / data integrity (raised to 70 in batch 2) ───
        // 2026-12-22：单测实测 44.09/42.65/74.51/27.00，抬到 floor(42, 40, 72, 25)。
        // 行覆盖仍低于 P1 70 目标：persist/hydrate 语义主要由 pnpm test:db 真库集成承担，
        // 后续优先补真库用例而非堆 mock。
        "src/lib/db/**": floor(42, 40, 72, 25),
        // 2026-12-10：agent-bus-redis 用假 ioredis 打通后（该文件 100% 行覆盖），
        // queue/** 实测 81.95/80.41/75.79/71.05，按「实测减 2」抬到
        // floor(79, 78, 73, 69)。
        "src/lib/queue/**": floor(79, 78, 73, 69),
        // 2026-12-09：补 store / run-handler / graph 分支用例后，agent/** 实测
        // 99.65/98.29/97.64/92.57（直属目录 branch 从 70.03 升到 90.77）。
        // branches 在 CI 上实测 90.77（v8 跨 worker 会丢少量分支数据，比本地低
        // 约 1.8），故该维按 CI 实测减 2 取 89，其余按本地实测减 2。
        "src/lib/agent/**": floor(97, 96, 95, 89),
        "src/lib/chat/**": floor(87, 85, 84, 75),
        "src/lib/kb/**": floor(81, 75, 76, 66),
        "src/lib/security/**": floor(81, 75, 77, 80),
        // 2026-12-22：按实测 95.33/92.98/100/87.10 减 2 抬到 floor(93, 90, 98, 85)。
        "src/lib/storage/**": floor(93, 90, 98, 85),
        "src/lib/upload/**": floor(98, 98, 98, 94),
        "src/lib/collab/**": floor(87, 83, 82, 74),
        "src/lib/webhooks/**": floor(92, 86, 88, 81),
        "src/lib/realtime/**": floor(92, 89, 94, 74),
        // 2026-12-22：CI 统计口径下 functions/branches 低于本地（最低实测
        // 89.47/90.23/84.61/75.30），按最低实测减 2 取 floor(87, 88, 82, 73)。
        "src/lib/llm/**": floor(87, 88, 82, 73),
        "src/lib/health/**": floor(79, 78, 86, 71),
        "src/lib/admin/**": floor(79, 73, 67, 49),
        "src/lib/notifications/**": floor(96, 90, 93, 69),
        "src/lib/integrations/**": floor(60, 57, 50, 51),
        "src/lib/knowledge-graph/**": floor(93, 90, 92, 79),
        "src/lib/models/**": floor(96, 93, 98, 88),
        // 2026-12-09：provider.test.ts 覆盖四类搜索的映射/降级与抓取清洗后，
        // external/** 实测 96.61/95.48/100/79.65，按「实测减 2」设为
        // floor(94, 93, 98, 77)（此前只是统计项，没有门槛）。
        "src/lib/external/**": floor(94, 93, 98, 77),

        // ── P2: statistics only (no threshold) — email / theme / voice / i18n /
        // marketing / validation / openapi / observability. They roll up into the global
        // floor above.

        // Top-level helpers (rate-limit, config, crypto, secrets, sse, ...).
        "src/lib/*.ts": floor(71, 70, 74, 68),
      },
    },
  },
});
