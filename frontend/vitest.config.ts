import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  // Component tests import .vue single-file components; the production config
  // keeps its plugins in vite.config.ts, which Vitest does not merge when a
  // dedicated vitest.config.ts exists.
  plugins: [vue()],
  resolve: {
    alias: {
      "@": srcDir,
      "@kai/shared": fileURLToPath(new URL("../packages/shared/src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 15_000,
    // threads 池避免 CI 上 forks 合并丢失 v8 分支数据（与根 vitest.config.ts 一致）。
    pool: "threads",
    coverage: {
      provider: "v8",
      // 初始 ratchet 只覆盖已有专项单测的核心 composable / 状态机 / SSE / 权限态模块，
      // 后续扩面时同步抬高门槛（只升不降）。
      include: [
        "src/lib/infra/event-stream.ts",
        "src/lib/infra/error-text.ts",
        "src/lib/domain/kb-events.ts",
        "src/lib/domain/presence.ts",
        "src/lib/domain/workspace-store.ts",
        "src/lib/domain/team-permissions.ts",
      ],
      reporter: ["text", "text-summary", "json-summary"],
      thresholds: {
        // 2026-12-31 实测 lines 100 / statements 98.52 / functions 100 / branches 86.86，
        // 按实测留约 2 点缓冲设置初始 ratchet（只升不降）。
        lines: 98,
        statements: 96,
        functions: 98,
        branches: 84,
      },
    },
  },
});
