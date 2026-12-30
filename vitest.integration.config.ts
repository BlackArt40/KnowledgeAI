// HTTP 接口集成测试（C4）：打运行中的生产 Next 服务（默认 http://localhost:3000，
// 可用 KAI_TEST_BASE 覆盖），不走单测的内存 mock，也不参与单测覆盖率 ratchet。
//
// 运行方式：
//   pnpm build && pnpm start          # 终端 1（记得设 AUTH_SECRET 与高 RATE_LIMIT_*）
//   pnpm test:integration            # 终端 2（KAI_TEST_BASE=http://localhost:3100 可改目标）
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    // 与 vitest.config.ts / vitest.db.config.ts 的 coverage 完全隔离：不统计、不设阈值，
    // 避免 `vitest run --coverage` 误伤单测 ratchet。
    coverage: { enabled: false },
    // 共享同一个生产服务与演示账号状态（限流窗口、任务列表、密钥列表），文件串行执行。
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
