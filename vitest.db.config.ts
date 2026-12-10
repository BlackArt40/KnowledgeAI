// Batch 3: real-database tests. Separate config because these need a live
// PostgreSQL (CI `quality` job service, local docker/psql) instead of the
// in-process stores the unit suite relies on.
//
//   pnpm test:db        # skips (exit 0 + SKIP notice) when DATABASE_URL is unset
//
// 2026-12-10：这份配置也开始收覆盖率（只统计 src/lib/db/**，单独落在
// coverage/db 不覆盖单测那份），并带门槛。注意它与 `pnpm test:unit` 的 db/**
// 覆盖率是**两份独立的数**：单测走 mock-Prisma 覆盖分支逻辑，这里走真库覆盖
// 写穿/回源的 SQL 行为，两边都不能单独代表全貌。
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  resolve: { alias: { "@": srcDir } },
  test: {
    include: ["tests/db/**/*.test.ts"],
    environment: "node",
    // One shared database: parallel files would fight over rows.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/lib/db/**"],
      // 与单测的覆盖率分开落盘，互不覆盖（单测那份在 coverage/ 根目录）
      reportsDirectory: "coverage/db",
      reporter: ["text-summary", "json-summary"],
      // 基线来自三组用例的实测（34.40/30.50/28.75/37.95）：schema 语义、
      // hydrate 往返、team/admin 水合。按「实测减 2」取整；仍剩部分未覆盖的
      // 单行水合（如 exports/usage）留给后续真库用例。
      thresholds: { lines: 32, statements: 28, functions: 26, branches: 35 },
    },
  },
});
