# KnowledgeAI · 测试体系说明

C4（2026-12-30）起测试体系统一为 **3 层**：Vitest（单测/契约 + 真 DB 与 HTTP 集成）、针对生产构建单镜像的 Playwright E2E、以及只覆盖外部沙箱/真 OCR/限流阶梯的少量 smoke。

## 三层测试矩阵

| 层 | 命令 | 代码位置 | 打什么 / 前置条件 |
| --- | --- | --- | --- |
| 1a. 单测与契约（Vitest） | `pnpm test:unit` | `src/lib/**/*.test.ts`、`packages/shared/**/*.test.ts` | 纯内存 + mock，不走外部服务；带按目录覆盖率 ratchet（`vitest.config.ts`） |
| 1b. 真 DB 集成（Vitest） | `pnpm test:db` | `tests/db/**/*.test.ts` | 真实 PostgreSQL（`DATABASE_URL` 未设置时整体 SKIP）；CI `quality` job 提供 |
| 1c. HTTP API 集成（Vitest） | `pnpm test:integration` | `tests/integration/**/*.test.ts` | 打运行中的生产 Next 服务（默认 `http://localhost:3000`，可用 `KAI_TEST_BASE` 覆盖）；配置 `vitest.integration.config.ts`（独立无 coverage 阈值，60s 超时，文件串行） |
| 2. 浏览器 E2E（Playwright，生产单镜像） | `pnpm test:e2e`（根）、`pnpm -C frontend test:e2e`（Vue 全量） | `e2e/*.spec.ts`、`frontend/e2e/*.spec.ts` | 只针对 `pnpm build` 后的 `next start` 单镜像（Next 同时服务 `public/` Vue 页面与 `/api/**`），不再使用 `vite preview` 或 `next dev`/`vite dev` 双进程拓扑 |
| 3. 少量 smoke | `pnpm test:smoke`（lib）、`npx tsx scripts/smoke/run-all.ts --group limits,infra` | `scripts/smoke/`（登记于 `lib/manifest.ts`） | 仅 `lib`（真 parser/OCR `test-parser`）、`limits`（默认限流阶梯 `test-rate-limit`）、`infra`（外部协议/独立实例：单镜像、health、Widget、OAuth mock、OCR、真 DB 持久化、S3） |

补充：延迟门禁 `pnpm test:perf`（`scripts/performance/load.mjs`，autocannon 打生产构建并断言 p95 阈值）在 CI `integration` job 中单独跑在 `:3100` 实例上。

## 已退役的测试形态

- `tests/api/api-test.mjs`（441 行裸 `.mjs` 脚本）与 `tests/helpers.mjs` 已删除：全部接口断言迁移为 `tests/integration/api.test.ts` 中的 Vitest 原生断言，失败直接以非零退出码反映，不再手写 Markdown 报告或仅打印计数。
- 更早的 `tests/functional/`、`tests/performance/` 旧目录，以及 smoke 的 `http` / `ui` 组，均已于 2026-12-30 的 A/B 阶段退役删除（页面壳/交互由 Playwright 承担，API 契约由 Vitest 承担）。
- 已下线的产品能力（如 Billing 收银台订单、群机器人 Bot、PWA 离线缓存）不再出现在任何测试层中；`/sw.js` 仅保留自注销清理桩。

## 本地运行方式

### 1. Vitest 单测与真 DB

```bash
pnpm test:unit
DATABASE_URL=postgresql://... pnpm test:db   # 无 DATABASE_URL 时自动 SKIP
```

### 2. HTTP API 集成（打生产服务）

`pnpm build` 会把 `frontend/dist`（含 `home.html`、`index.html`、`assets/`）拷入 `public/` 并完成 `next build`。

```bash
# 终端 1：启动生产单镜像（生产模式必须有非公开占位符的 AUTH_SECRET，并建议抬高限流）
AUTH_SECRET="local-integration-secret-7d9f2c4a81b64e3fa95062d8" \
RATE_LIMIT_PER_MIN=20000 RATE_LIMIT_ANON_PER_MIN=5000 RATE_LIMIT_KB_PER_MIN=20000 \
RATE_LIMIT_KEY_PER_MIN=5000 RATE_LIMIT_AGENT_PER_MIN=500 \
pnpm start

# 终端 2：运行 Vitest 集成套件
pnpm test:integration
# 若服务不在默认 3000 端口：
# KAI_TEST_BASE=http://localhost:3100 pnpm test:integration
```

### 3. Playwright E2E（生产单镜像）

根 `playwright.config.ts` 与 `frontend/playwright.config.ts` 的 `webServer` 都只有一个 `next start` 生产服务：

- 若本地已有 `.next/BUILD_ID` 与 `public/home.html`/`index.html`，直接执行 `pnpm start`；否则自动补跑 `pnpm build && pnpm start`。
- CI（`CI=true`）下 `reuseExistingServer: false`，绝不复用 dev server；CI `e2e` job 先完整执行 `pnpm build`，再依次跑根套件和前端套件（各自串行拉起并释放 `:3000`）。
- 本地默认 `BASE_URL=http://localhost:3000`。若本机 `:3000` 已被其它服务占用，可指定独立端口（`webServer` 会把该端口通过 `PORT` 传给 `next start`）：

```bash
BASE_URL=http://localhost:3210 pnpm test:e2e
BASE_URL=http://localhost:3211 pnpm -C frontend test:e2e
# 或在同一端口串行复用已启动的生产服务（本地 reuseExistingServer=true）
```

视觉基线（`frontend/e2e/visual.spec.ts`）默认跳过，设 `VISUAL_REGRESSION=1` 才比对平台相关 PNG；基线生成走 `.github/workflows/visual-baselines.yml`（同样使用生产单镜像 webServer）。

### 4. Smoke 与延迟门禁

- `pnpm test:smoke` 无需服务（真解析 / OCR）。
- `limits` 组需要在**未抬高限流**的服务上单独跑（默认档位 `anon 20 < kb 60 < user 200 < key 500`）。
- `infra` 组参考 CI `smoke-infra` job（部分脚本自行 spawn 独立 `next start` 实例）。
