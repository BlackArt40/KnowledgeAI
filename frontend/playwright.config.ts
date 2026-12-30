import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// 前端 Vue E2E 同样对齐生产单镜像：不再起 vite dev(:5173) + next dev(:3000)，
// 而是只拉起生产 `next start`（由根 `pnpm build` 把 frontend/dist 拷入 public/），
// 由 Next 同时服务 Vue 页面与 `/api/**`。本地 / CI 有构建产物时直接 `pnpm start`。
const rootDir = fileURLToPath(new URL("..", import.meta.url));
const baseURL = (process.env.BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const port = new URL(baseURL).port || "3000";

const hasBuild =
  existsSync(join(rootDir, ".next", "BUILD_ID")) &&
  existsSync(join(rootDir, "public", "home.html")) &&
  existsSync(join(rootDir, "public", "index.html"));

export default defineConfig({
  testDir: "e2e",
  // 生产构建页面首屏加载远快于 vite dev 冷编译，保留 120s 兜底慢 runner
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 1,
  fullyParallel: false,
  use: {
    baseURL,
    locale: "zh-CN",
  },
  webServer: [
    {
      cwd: rootDir,
      command: hasBuild ? "pnpm start" : "pnpm build && pnpm start",
      url: `${baseURL}/api/health`,
      // CI 下不复用其它进程：根 e2e 与前端 e2e 串行各自拉起/释放 :3000，互不抢端口
      reuseExistingServer: !process.env.CI,
      timeout: hasBuild ? 120_000 : 600_000,
      env: {
        PORT: port,
        AUTH_SECRET: process.env.AUTH_SECRET || "c4-e2e-local-auth-secret-7d9f2c4a81b64e3fa95062d8",
        // 套件 ~9 次登录 + 连续页面跳转，抬高限流避免撞默认档位（默认限流由 smoke limits 测）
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
