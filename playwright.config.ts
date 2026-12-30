// 根 E2E：针对生产单镜像（`pnpm build` 后 `next start`）的整站契约。
// 生产形态是单进程：Next 在 :3000 同时服务 `/api/**` 与 Vue 页面
// （`/` → public/home.html，其余非 API 路由 → public/index.html）。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const rootDir = __dirname;
const hasBuild =
  existsSync(join(rootDir, ".next", "BUILD_ID")) &&
  existsSync(join(rootDir, "public", "home.html")) &&
  existsSync(join(rootDir, "public", "index.html"));
const baseURL = (process.env.BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const port = new URL(baseURL).port || "3000";

// CI 先跑完整 `pnpm build` 再跑 `pnpm test:e2e`（此时只执行 `pnpm start`）；
// 本地若尚无构建产物，webServer 自动补 `pnpm build`。

export default defineConfig({
  testDir: "e2e",
  timeout: 90_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    headless: true,
    // 固定中文 locale：应用按语言包渲染，E2E 断言基于中文文案
    locale: "zh-CN",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  // 跨引擎守住营销页 / 认证守卫 / 退出登录的行为差异（webkit 暂缓）。
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  ],
  webServer: [
    {
      cwd: rootDir,
      command: hasBuild ? "pnpm start" : "pnpm build && pnpm start",
      url: `${baseURL}/api/health`,
      // CI 绝不复用已占用端口的 dev / 旧服务，避免打到错误拓扑
      reuseExistingServer: !process.env.CI,
      timeout: hasBuild ? 120_000 : 600_000,
      env: {
        PORT: port,
        // 生产模式拒绝公开占位密钥；缺省给一次性本地测试密钥（非公开占位符）
        AUTH_SECRET: process.env.AUTH_SECRET || "c4-e2e-local-auth-secret-7d9f2c4a81b64e3fa95062d8",
        // 抬高限流阈值避免整站套件误触 429（限流档位本身由 smoke limits 组断言）
        RATE_LIMIT_PER_MIN: "20000",
        RATE_LIMIT_ANON_PER_MIN: "5000",
        RATE_LIMIT_KB_PER_MIN: "20000",
        RATE_LIMIT_KEY_PER_MIN: "5000",
        RATE_LIMIT_AGENT_PER_MIN: "500",
        RATE_LIMIT_INTEGRATION_PER_MIN: "5000",
      },
    },
  ],
});
