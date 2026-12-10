// P6-3 → batch 1: Vitest config - unit tests for the whole `src/lib` surface.
//
// Coverage scope used to be rag/auth/billing/team only, so the largest modules
// (db 3.3k LOC, agent 2.2k, queue 1.5k) were invisible. It now covers every
// module under src/lib with a **ratchet** threshold per directory: each value
// is the measured baseline (2026-11-06, 111 files / 730 tests) minus a 2-point
// margin. CI stays green on the current state and can only move up; never lower
// a number to make a build pass.
//
// P0 (auth / billing / team / workspace / apikeys / rag / obs-redact) is at its
// ≥85 target. P1 (db / queue / agent / chat / kb / security / storage / upload /
// collab / webhooks / realtime / llm / health / admin / notifications /
// integrations / kg / models) sits on its baseline floor and is raised to ≥70
// on its measured baseline floor (a ratchet: raise as tests land, never lower).
// P2 (external / email / voice / validation / openapi / obs) is statistics-only.
//
// Tests for the isomorphic package live next to their source under
// packages/shared/** and run here as well; coverage only counts src/lib.
//
// Excluded on purpose (each needs a live service or has no runtime code):
//   - rag/ocr.ts                      tesseract binaries + filesystem fixtures
//   - rag/vector-index-interface.ts    interface only (backends are memory/pgvector)
//   - rag/types.ts, team/types.ts     type-only modules
//   - every *.test.ts                 the probes themselves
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
    // Coverage gates must be deterministic: with one fork per file the V8
    // reports of modules exercised by several test files drifted between runs
    // (workspace/** functions measured 81.5% / 88.9% / 100% for one commit).
    // Vitest 4 replaced poolOptions with this top-level switch; it also runs
    // the whole suite in ~13s instead of ~40s (module cache is shared).
    fileParallelism: false,
    // #169：`fileParallelism: false` 只保证串行，实测每轮仍会起 33 个进程，
    // v8 覆盖率要在 worker 之间合并——CI 上约一半的运行会丢掉某个测试文件的
    // 分支数据（webhooks 71.79% vs 84.61%，分母都是 39）。threads 池的覆盖率
    // 由主线程统一收集，本地实测全绿且耗时持平（57s vs 61s）。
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
        "src/lib/rag/ocr.ts",
        "src/lib/rag/vector-index-interface.ts",
        "src/lib/rag/types.ts",
        "src/lib/team/types.ts",
      ],
      reporter: ["text", "text-summary", "json-summary", "json"],
      thresholds: {
        // Floors come from the LOWEST observed run (local + CI), minus 3:
        // some suites take timer/filesystem paths whose line count differs by
        // a few points between machines. The gate is here to catch real
        // regressions, not scheduler noise.
        // 2026-12-09：agent 编排 + store/run-handler 分支补齐后全局实测
        // 79.54/76.73/80.17/65.83，按「最低实测减 4」抬到 floor(75, 72, 76, 62)。
        ...floor(75, 72, 76, 62),

        // ── P0: money / identity / tenant boundary / cited answers ────────
        "src/lib/auth/**": floor(93, 90, 94, 86),
        "src/lib/billing/**": floor(88, 86, 91, 71),
        "src/lib/team/**": floor(95, 92, 95, 82),
        "src/lib/workspace/**": floor(93, 92, 85, 65),
        "src/lib/apikeys/**": floor(96, 92, 97, 91),
        "src/lib/rag/**": floor(87, 85, 92, 77),
        // PII in provider error bodies: redaction is a single 40-line module,
        // so it is held near-total instead of at the directory average.
        "src/lib/obs/redact.ts": floor(97, 97, 97, 97),

        // ── P1: availability / data integrity (raised to 70 in batch 2) ───
        "src/lib/db/**": floor(33, 32, 43, 21),
        // 2026-12-09：补 handlers.test.ts（五个 job handler + webhook 投递全路径）
        // 后，queue/** 实测 71.43/69.43/65.26/61.84，按「实测减 2」抬到
        // floor(69, 67, 63, 59)。（handler 本体 handlers.ts 已 100% 行覆盖。）
        "src/lib/queue/**": floor(69, 67, 63, 59),
        // 2026-12-09：补 store / run-handler / graph 分支用例后，agent/** 实测
        // 99.65/98.29/97.64/92.57（直属目录 branch 从 70.03 升到 90.77）。
        // branches 在 CI 上实测 90.77（v8 跨 worker 会丢少量分支数据，比本地低
        // 约 1.8），故该维按 CI 实测减 2 取 89，其余按本地实测减 2。
        "src/lib/agent/**": floor(97, 96, 95, 89),
        "src/lib/chat/**": floor(55, 53, 61, 38),
        "src/lib/kb/**": floor(58, 56, 62, 43),
        "src/lib/security/**": floor(68, 65, 68, 65),
        // 2026-12-09：cleanup.ts 补测试后（8 个用例覆盖孤儿分片/孤儿 KB 目录/
        // 过期文件/未解析文档保护/定时器），storage/** 实测升到
        // 67.46/64.26/60.00/43.33，按「实测减 2」抬回 floor(65, 62, 58, 41)。
        // （此前因删除未接线链路一度降到 16/14/28/8，现在加回来了。）
        "src/lib/storage/**": floor(65, 62, 58, 41),
        "src/lib/upload/**": floor(97, 97, 97, 92),
        "src/lib/collab/**": floor(86, 82, 81, 73),
        "src/lib/webhooks/**": floor(91, 86, 87, 81),
        "src/lib/realtime/**": floor(89, 88, 90, 74),
        "src/lib/llm/**": floor(82, 84, 81, 67),
        "src/lib/health/**": floor(78, 77, 85, 70),
        "src/lib/admin/**": floor(73, 68, 62, 45),
        "src/lib/notifications/**": floor(95, 90, 92, 66),
        "src/lib/integrations/**": floor(58, 56, 49, 50),
        "src/lib/kg/**": floor(92, 90, 92, 75),
        "src/lib/models/**": floor(65, 53, 44, 43),
        // 2026-12-09：provider.test.ts 覆盖四类搜索的映射/降级与抓取清洗后，
        // external/** 实测 96.61/95.48/100/79.65，按「实测减 2」设为
        // floor(94, 93, 98, 77)（此前只是统计项，没有门槛）。
        "src/lib/external/**": floor(94, 93, 98, 77),

        // ── P2: statistics only (no threshold) — email / theme / voice / i18n /
        // marketing / validation / openapi / obs. They roll up into the global
        // floor above.

        // Top-level helpers (rate-limit, config, crypto, secrets, sse, ...).
        "src/lib/*.ts": floor(56, 54, 59, 41),
      },
    },
  },
});
