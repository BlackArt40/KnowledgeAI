# KnowledgeAI · API 接口集成测试

`tests/api/api-test.mjs` 是打运行中 Next 服务的接口验收层（页面交互与页面壳检查由 Playwright `e2e/`、`frontend/e2e/` 承担，延迟门禁由 `scripts/performance/load.mjs` 承担）。

原 `tests/functional/`（页面壳 + 少量 API 流程）与 `tests/performance/`（只打印分位数、不按延迟阈值判失败的旧性能脚本）已于 2026-12-30 退役删除。CI 的 `integration` job 直接执行 `tests/api/api-test.mjs` 与 `scripts/performance/load.mjs`。

| 层 | 入口 | 打什么 |
| --- | --- | --- |
| 单元测试 | `pnpm test:unit` | vitest，`src/lib/**` 与 `packages/shared/**` |
| 真实数据库测试 | `pnpm test:db` | vitest，需要 `DATABASE_URL` |
| API 接口集成 | `pnpm test:integration` | 运行中的 Next API（:3000，`tests/api/api-test.mjs`） |
| 延迟门禁 | `pnpm test:perf` | autocannon 打生产构建路由并断言 p95 阈值（`scripts/performance/load.mjs`） |
| 冒烟验收 | `pnpm test:smoke` / `--group limits,infra` | `scripts/smoke/` 的 `lib` / `limits` / `infra` 三组 |
| 浏览器端到端 | `pnpm test:e2e`、`pnpm -C frontend test:e2e` | Playwright |

## 运行

推荐打生产构建（与 CI `integration` job 一致）：

```bash
pnpm build && pnpm start                                   # Next 服务，:3000（build 已含 frontend 构建与页面）
node tests/api/api-test.mjs                                 # 或 pnpm test:integration
```

基址可用 `KAI_TEST_BASE`（默认 `http://localhost:3000`）覆盖。共用工具（`login` / `api` / `BASE` / `AUTH`）在 `tests/helpers.mjs`。脚本运行后生成中文命名的 Markdown 报告（已被 `.gitignore` 忽略，不入库）。

### 接口测试内容

按模块逐个打 `/api/*`：知识库、问答、Agent、团队、计费、密钥、安全隐私、管理后台，以及错误用例。SSE 用例断言 `/api/chat` 的 `token` / `done` 帧与 `/api/agent/run` 的 `init` / `step` / `done` 帧。

## 注意

- 脚本使用演示账号登录，并会创建知识库、订单等数据。本地限流默认档位较低，连续跑容易触发 429；需要时可按 `.env.example` 中的说明调高 `RATE_LIMIT_*`。
- 脚本使用演示账号登录，只适用于本地或 CI 的一次性环境。
