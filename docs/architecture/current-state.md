---
title: 当前运行形态（单一事实源）
description: 单镜像拓扑、本地双端起服、数据/队列语义、单副本生产部署、CI 与迁移口径；其他文档与此冲突时以本页为准
type: reference
category: architecture
level: L1
version: 1.0.3
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-31
review_interval: 90
status: published
applies_to: ">=1.4.0"
related:
  - engineering-guide.md
  - rag-engine.md
  - agent-orchestration.md
  - adr/adr-0010-single-runtime-consolidation.md
  - adr/adr-0011-single-replica-boundary.md
---

# 当前运行形态（单一事实源）

> 本页是“现在代码怎么跑”的唯一入口；历史服务拆分拓扑（nginx / Java / Python）已退役（见 [ADR-0010](adr/adr-0010-single-runtime-consolidation.md)），
> 与本文冲突时以本文与代码为准。
>
> 仓库收录范围：本页、`engineering-guide.md`、`rag-engine.md`、`agent-orchestration.md` 与 `adr/` 在 `docs/architecture/` 下随仓库公开；
> 运维手册、个人工作笔记等本地工作文档不随仓库分发。

## 1. 拓扑

```text
本地开发：Next API :3000  +  Vite :5173
生产：单个 Next 镜像 :3000
        ├─ /            → public/home.html（预渲染）
        ├─ /<spa-route> → public/index.html（Vue Router fallback）
        ├─ /api/**      → Next Route Handlers
        ├─ /assets/**   → Vue 构建产物
        └─ /sw.js, /manifest.webmanifest, /vendor/**, /widget/** → public/
      + 同镜像 worker 进程（node worker.mjs）
```

- Vue 页面不再是独立静态站；`pnpm build` 会把 `frontend/dist` 复制到根 `public/`。
- 没有 nginx 网关、Java 业务服务、Python AI 服务、Flyway、`deploy/` 或 `k8s/split.yaml`。
- **显式单副本边界（ADR-0011）**：生产固定 `replicas: 1`。内存读真源（ADR-0001）使副本
  之间的 KB/文档/会话快照天然不一致；扩容前必须同时满足：读路径跨副本一致（或粘性会话
  + 失效策略）、对象存储覆盖上传→解析→下载→清理、共享队列后端、两副本端到端验收。
  文件读取已统一走存储抽象（S3 或本地），不再假设本地卷。
- 外部反向代理可选；若存在，`/api/*` 需关闭 buffering 并放宽 SSE 读超时。

## 2. 本地起服

```bash
pnpm install
pnpm dev                    # Next API :3000（演示模式，无需 env）
pnpm -C frontend dev        # Vue :5173，/api 代理到 :3000
```

生产预览：

```bash
pnpm build                  # frontend build → copy-vue-dist → next build
pnpm start                  # :3000，页面与 API 同源
```

> 不要执行 `pnpm build` 后再 `pnpm -C frontend build`；第二次构建不会重新复制到 `public/`，
> 会让 `next start` 继续使用旧页面。

## 3. 运行时模式

| 维度 | 默认（无配置） | 生产配置 |
|---|---|---|
| 数据 | `globalThis` 内存 store，重启即失（`ws_default` 演示种子仅在此模式注入） | `DATABASE_URL` + Prisma；启动由 `instrumentation-node.ts` 后台预热 `hydrateFromDb()`（单飞，不在请求关键路径阻塞；未 `ready` 前 proxy 业务请求与 `/api/health/ready` 返回 503，健康探针直通），多数写先改内存再异步 `persistX()`（删除、`WorkspaceMember` 成员/角色写与用户身份关键写——ADR-0013，含 `version` OCC——为先 DB 后内存；以及 `UserSecurity` 2FA/会话/隐私写（`persistSecurityState`，含 `UserSecurity.version` OCC）也均为先 DB 后内存；仅 `lastLoginAt` 有限重试保留 RPO ≠ 0 边界） |
| 队列 | 进程内队列，`QUEUE_CONSUMER=web` | `REDIS_URL` + BullMQ，独立 `worker` |
| 向量 | 内存向量 + BM25 | `VECTOR_STORE=pgvector`；`kb_chunks` 由 `vector-index-pgvector.ts` 运行时创建 |
| LLM | 本地抽取式回退 | `OPENAI_API_KEY` / `CHAT_MODEL` / `EMBEDDING_MODEL` |
| 认证 | demo 账号 + 自签 `kai-token` | 同一套 `AUTH_SECRET`；NextAuth 仅作 OAuth 协议引擎（Auth.js JWE 只是 10 分钟 OAuth 握手中转票据，bridge 所有终态跳转统一焚毁，浏览器用户会话只有 `kai-token`；`kai_sk_` API key 为机器调用凭证） |

**内存是读真源，DB 是恢复副本**。多实例或 worker 写入后需要 `loadXxxFromDb()` 补拉；不要把内存 store
当成跨进程共享状态。

量化入口：`GET /api/admin/monitoring` 的 `memory` 字段给出水合耗时/行数、各 store 条目数
（`src/lib/db/footprint.ts`）与跨进程回源次数/耗时（`recordStaleRead`）。

## 4. 数据与迁移

- 唯一迁移来源：`prisma/migrations/`，当前 **33** 个目录；`prisma/schema.prisma` 当前 **29** 个 model。
- Prisma 7：CLI 配置在根目录 `prisma.config.ts`（连接串 / shadow / seed），Client 经
  `src/lib/db/adapter.ts` 的 driver adapter 连接；连接串里的 `?schema=` 由 adapter 转成
  schema + `search_path`（原始 SQL 也生效）。
- 历史 Flyway V1–V21 已删除。Flyway→Prisma 收编工具（`pnpm db:baseline`）已于 2026-11-30 退役：唯一带 `flyway_schema_history` 的主机确认下线，本机与远端都不再有 Flyway 时代的库（见 `docs/ops/migration-baseline.md`）。
- 租户成员/工作区角色由 `WorkspaceMember(workspaceId, userId, role)` 表（唯一约束 `[workspaceId, userId]`，FK 到 Workspace/User 均 `ON DELETE CASCADE`）承载；迁移 `20261230130000_add_workspace_members` 从 `Workspace.ownerId`、`Workspace.members` 与 `TeamMember` 幂等回填，启动水合对零成员行的工作区做自愈回填。`Workspace.members` 列保留不删但运行期不再写入。
- `kb_chunks`（小写蛇形列 `kb_id` 等）是 pgvector 运行期表，由 `vector-index-pgvector.ts` 的运行时 DDL 创建（`embedding vector` 列走 raw SQL），不在 Prisma 迁移里、不要删除。历史遗留的 `model KbChunk`（驼峰 `"KbChunk"` 死表）及 `KnowledgeBase.desc` 冗余列已于 2026-12-30 通过迁移删除（`desc` 数据先回填 `description`），与运行期向量表 `kb_chunks` 无关，切勿误删 `kb_chunks`。

## 5. CI 与门禁

- 7 个必需（required）检查 job：`quality / unit / frontend / integration / smoke / smoke-infra / e2e`；另有非必需 job `compose-topology`（真实 app + worker + PostgreSQL/pgvector + Redis 的 compose 拓扑验收：web 入队 → worker 解析 → web 问答命中，且在每个 PR 构建完整生产 Dockerfile runner/deps 镜像；PR 镜像构建覆盖由它承担）。`docs` job 已于 2026-11-28 移除。
- 覆盖率按 `vitest.config.ts` 的 per-directory ratchet；文档不再复述固定百分比。
- 分支保护：7 个 required check，0 approvals（solo maintainer）。
- `quality` 跑 typecheck、迁移漂移校验、空库迁移重放、真库回归、lint、`check:dead-exports`（脚本位于 `scripts/tools/dead-exports.mjs`）、依赖审计、`shellcheck` 与 `pnpm build`（Vue 构建 + copy + Next 构建）。
- 测试为三层结构：Vitest（单测/契约 + `test:db` 真库回归 + `test:integration` HTTP 接口，后者打 `pnpm build && pnpm start` 启动的生产服务 `tests/integration/**/*.test.ts`）、Playwright（根与前端套件均先 `pnpm build` 再只打 `next start` 生产单镜像）、少量 smoke（`lib`/`limits`/`infra`）；裸 `.mjs` API 脚本与 `vite preview`/`vite dev` 测试拓扑已退役。
- `docs/` 下除 `architecture/adr/`、`architecture/current-state.md`、`architecture/engineering-guide.md`、`architecture/rag-engine.md`、`architecture/agent-orchestration.md`、`architecture/capacity-benchmark.{md,json}` 外的文档（含 `ops/`、`archive/`、`standards/` 等）、`deliverables/`、`.vitepress/`、`AGENTS.md` 与 `/scripts/local/` 都是本地工作文件（已加入 `.gitignore` 排除），**不进仓库**；入库检查/审计工具统一放 `scripts/tools/`（frontmatter / env-parity 仍只在本机手动运行，不接 CI）。API 文档以运行时的 `/docs` 与 `GET /api/openapi.json` 为准。

## 6. 生产部署与演示账号保护

- **单副本 compose 部署**：生产更新统一走 `scripts/deploy/deploy.sh`（compose app/worker 支持 `KAI_IMAGE` 覆盖镜像名）：
  以 `KAI_IMAGE` 指定预构建镜像 → 先运行一次性 `migrate` 服务执行 `prisma migrate deploy` → `docker compose up -d --no-build app worker` 替换容器 → 以 `/api/health/ready`（水合 `ready`、DB `SELECT 1`、Redis `PING`、LLM `/models` 真实连通性探测，未配置的依赖跳过，异常或水合未完成返回 503）作为就绪门（默认超时 `KAI_READINESS_TIMEOUT=120s`）→ 失败时回滚到上一镜像。
  - **诚实边界**：单副本替换容器存在**秒级维护窗口**，不是零停机；数据库迁移必须与旧镜像向后兼容（先加列/兼容约束，后清理），保证回滚时旧代码仍能读新 schema。
  - 发布 workflow（`.github/workflows/deploy-prod.yml`）同样改为单副本部署：部署 job 挂 `environment: production` 审批门，且缺少 `PROD_HOST` 配置时直接失败（不再静默跳过）。
- **compose 默认不 seed**：`docker compose up -d` 默认只启动迁移、app、worker 与基础设施，`seed` 服务挂在 `profiles: ["seed"]` 下不会启动；需要演示数据时显式执行 `docker compose --profile seed up seed`。
- **生产演示账号保护（PR #228，`src/lib/security/seed-guard.ts`）**：`NODE_ENV=production` 下执行 `prisma/seed.ts` 必须同时设置 `SEED_DEMO=true` 与 `ALLOW_PRODUCTION_DEMO_SEED=true`；应用启动时若检测到数据库中存在公开密码（`password123`）的演示账号，默认拒绝启动，除非显式设置 `ALLOW_DEMO_USERS_IN_PRODUCTION=true`（生产切勿开启）。

## 7. 仓库地图

| 路径 | 职责 |
|---|---|
| `src/app/api/**` | HTTP/SSE 路由；认证、校验、编排 |
| `src/lib/**` | 业务逻辑；16 个 `store.ts` 是内存仓储，`db/store-factories.ts` 定义统一空形状，`db/persist/*` / `db/hydrate/*` 按域负责 DB 映射；`sse-produce.ts` 统一 SSE 心跳/超时/关流；`packages/shared` 存放前端专属同构模块 |
| `src/proxy.ts` | 限流 + CORS + trace + hydration 门；**不做认证** |
| `frontend/src/**` | Vue 页面、API 客户端、少量 Pinia（当前只有 theme） |
| `public/**` | 静态资产与 widget/vendor 单源（`sw.js` 为自注销清理桩，PWA 离线缓存已移至 appendix 分支）；`index.html`/`home.html`/`assets/` 是构建生成物 |
| `prisma/**` | schema + 迁移 + seed |
| `scripts/smoke/**` | 验收脚本；新脚本要登记到 `lib/manifest.ts` |
| `scripts/tools/**` | 随仓库入库的构建/检查工具（`dead-exports.mjs`、`check-env-parity.ts`、`check-docs-frontmatter.ts`、`coverage-by-dir.mjs`、`gen-api-reference.ts` 等） |

## 8. 已退役的拆分线（历史，不要按此执行）

2026-10 引入、2026-11-20 退役的服务拆分线已从仓库删除：`services/business`（Java 17 + Spring Boot）、
`services/ai`（Python + FastAPI）、nginx 网关与切流脚本、Flyway、split compose、`k8s/split.yaml`。
阶段 0～6 的实施手册与验收步骤不再保留独立页面，决策与删除范围见
[ADR-0010](adr/adr-0010-single-runtime-consolidation.md)。

其余历史材料：

- `docs/architecture/adr/adr-0008/0009`：superseded（按 ADR 编号规则保留原编号）。
- `docs/archive/**`：历史设计日志/路线图。
- `deliverables/service-split/**`：现仅保留前端重写 V1～V8 验收归档（本地文件）；拆分线 stage 1～6 / G1-G10 / 整合矩阵验收记录已于 2026-12-24 清理，可在本地文档库 `.git/knowledge-docs` 历史中回溯。
- `docs/ops/migration-baseline.md`：历史旧行审计口径与演示订阅收敛口径（一次性 `db:audit-legacy` 脚本与 `AUDIT_DATABASE_URL` 在实测归零后已于 2026-12-30 删除；运行时回填 `upgrade-legacy-stores.ts` 保留）；Flyway 收编流程已退役，不再是 schema 来源。

## 9. 可观测性栈与替换触发条件

当前使用自研轻量观测栈 `src/lib/observability/`（`log.ts` pino 结构化日志、`log-edge.ts` 代理轻量 JSON 日志、`trace.ts` 进程内 span/请求追踪、`metrics.ts` 指标环、`errors.ts` 错误上报、`redact.ts` 脱敏，约 1000 行）。它与“优先成熟框架”约定存在张力，登记为**待替换**；出现以下任一触发条件时评估整体替换为 OpenTelemetry + 成熟后端（如 Grafana/Tempo/Loki、Sentry 或托管 APM），在此之前不引入新的观测框架：

- `span` 数量或日志量超出进程内环形缓冲/单进程追踪能力（需要跨进程、跨实例的分布式追踪或长期指标存储）；
- 需要接入外部 APM/告警平台、链路采样、日志检索或合规审计留存（当前 `LOG_LOKI_URL` 仅为单点推送，`/api/admin/monitoring` 只有进程内快照）；
- 部署形态从 ADR-0011 的单副本单镜像变为多副本/多服务（`src/lib/observability/` 的内存 ring 与 trace context 无法聚合，替换为 OTel SDK + collector）；
- 需要按租户/用户维度做长期 SLI 计费或 SLA 报表。

替换时保持 `src/lib/observability/` 作为适配边界：业务侧只依赖 `log` / `trace` / `metrics` / `reportError` 接口，新后端通过适配层接入，并在 ADR 记录决策。

## 10. 新人勿踩

1. 不要 `git add .`（会带进 `.codebuddy/`）。
2. 不要删 `public/sw.js`（现为自注销清理桩，禁止恢复离线缓存拦截）、`kb_chunks`、Next API、Prisma。
3. 新增 store 字段改 `db/store-factories.ts`；`ensureStores` 和各 `store()` 都从这里取空形状，漏改只会在 DB 模式重启后暴露。
4. `src/proxy.ts` 不是认证中间件；认证在 route/lib。
5. 租户过滤不是自动的：`canViewKb/canEditKb` 等需要调用方显式传 workspace。
