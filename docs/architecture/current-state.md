---
title: 当前运行形态（单一事实源）
description: 2026-11-21 起的单镜像拓扑、本地双端起服、数据/队列语义、CI 与迁移口径；其他文档与此冲突时以本页为准
type: reference
category: architecture
level: L1
version: 1.0.2
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-24
review_interval: 90
status: published
applies_to: ">=1.4.0"
related:
  - overview.md
  - system-design.md
  - ../ops/deployment-guide.md
  - ../ops/env-vars.md
  - adr/adr-0010-single-runtime-consolidation.md
---

# 当前运行形态（单一事实源）

> 本页是“现在代码怎么跑”的唯一入口。`system-design.md` 中保留的 nginx/Java/Python 拓扑属于历史，
> 与本文冲突时以本文为准。
>
> 仓库收录范围：本页、`engineering-guide.md` 与 `adr/` 是进版本控制的文档；文中指向 `overview.md`、`ops/` 的链接
> 只在本地文档站点可用。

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
| 数据 | `globalThis` 内存 store，重启即失 | `DATABASE_URL` + Prisma；启动 `hydrateFromDb()`，写内存后异步 `persistX()` |
| 队列 | 进程内队列，`QUEUE_CONSUMER=web` | `REDIS_URL` + BullMQ，独立 `worker` |
| 向量 | 内存向量 + BM25 | `VECTOR_STORE=pgvector`；`kb_chunks` 由 `vector-index-pgvector.ts` 运行时创建 |
| LLM | 本地抽取式回退 | `OPENAI_API_KEY` / `CHAT_MODEL` / `EMBEDDING_MODEL` |
| 认证 | demo 账号 + 自签 `kai-token` | 同一套 `AUTH_SECRET`；NextAuth 仅作 OAuth 协议引擎（Auth.js JWE 只是 10 分钟 OAuth 握手中转票据，bridge 所有终态跳转统一焚毁，浏览器用户会话只有 `kai-token`；`kai_sk_` API key 为机器调用凭证） |

**内存是读真源，DB 是恢复副本**。多实例或 worker 写入后需要 `loadXxxFromDb()` 补拉；不要把内存 store
当成跨进程共享状态。

量化入口：`GET /api/admin/monitoring` 的 `memory` 字段给出水合耗时/行数、各 store 条目数
（`src/lib/db/footprint.ts`）与跨进程回源次数/耗时（`recordStaleRead`）。

## 4. 数据与迁移

- 唯一迁移来源：`prisma/migrations/`，当前 **31** 个目录。
- Prisma 7：CLI 配置在根目录 `prisma.config.ts`（连接串 / shadow / seed），Client 经
  `src/lib/db/adapter.ts` 的 driver adapter 连接；连接串里的 `?schema=` 由 adapter 转成
  schema + `search_path`（原始 SQL 也生效）。
- 历史 Flyway V1–V21 已删除。Flyway→Prisma 收编工具（`pnpm db:baseline`）已于 2026-11-30 退役：唯一带 `flyway_schema_history` 的主机确认下线，本机与远端都不再有 Flyway 时代的库（见 `docs/ops/migration-baseline.md`）。
- 租户成员/工作区角色由 `WorkspaceMember(workspaceId, userId, role)` 表（唯一约束 `[workspaceId, userId]`，FK 到 Workspace/User 均 `ON DELETE CASCADE`）承载；迁移 `20261230130000_add_workspace_members` 从 `Workspace.ownerId`、`Workspace.members` 与 `TeamMember` 幂等回填，启动水合对零成员行的工作区做自愈回填。`Workspace.members` 列保留不删但运行期不再写入。
- `kb_chunks`（小写蛇形列 `kb_id` 等）是 pgvector 运行期表，由 `vector-index-pgvector.ts` 的运行时 DDL 创建（`embedding vector` 列走 raw SQL），不在 Prisma 迁移里、不要删除。历史遗留的 `model KbChunk`（驼峰 `"KbChunk"` 死表）及 `KnowledgeBase.desc` 冗余列已于 2026-12-30 通过迁移删除（`desc` 数据先回填 `description`），与运行期向量表 `kb_chunks` 无关，切勿误删 `kb_chunks`。

## 5. CI 与门禁

- 7 个 job：`quality / unit / frontend / integration / smoke / smoke-infra / e2e`（`docs` job 已于 2026-11-28 随“文档不入库”策略移除）。
- 覆盖率按 `vitest.config.ts` 的 per-directory ratchet；文档不再复述固定百分比。
- 分支保护：7 个 required check，0 approvals（solo maintainer）。
- `quality` 的 `pnpm build` 已覆盖 Vue 构建 + copy + Next 构建；不需要单独前端构建 job。
- 测试为三层结构：Vitest（单测 + `test:db` 真库 + `test:integration` HTTP 接口，后者打运行中的生产服务）、Playwright（根与前端套件均只打 `next start` 生产单镜像）、少量 smoke（`lib`/`limits`/`infra`）；裸 `.mjs` API 脚本与 `vite preview`/`vite dev` 测试拓扑已退役。
- `docs/`（除进仓库的 `architecture/adr/`、`current-state.md`、`engineering-guide.md`）、`deliverables/`、`.vitepress/`、`AGENTS.md` 只是本机文档（已加入 `.gitignore` 排除），**不进仓库**；仓库内只保留 `README.md` 与上述 `docs/architecture/` 文档，API 文档以运行时的 `/docs` 与 `GET /api/openapi.json` 为准。frontmatter / env-parity 只在本机有意义，不要接回 CI。VitePress `docs:*` scripts 与 `vitepress`/`mermaid` 依赖已于 2026-12-30 从仓库移除（干净 clone 无配置本就跑不通，且属纯维护负担）。

## 6. 仓库地图

| 路径 | 职责 |
|---|---|
| `src/app/api/**` | HTTP/SSE 路由；认证、校验、编排 |
| `src/lib/**` | 业务逻辑；16 个 `store.ts` 是内存仓储，`db/store-factories.ts` 定义统一空形状，`db/persist/*` / `db/hydrate/*` 按域负责 DB 映射；`sse-produce.ts` 统一 SSE 心跳/超时/关流；`packages/shared` 存放前端专属同构模块 |
| `src/proxy.ts` | 限流 + CORS + trace + hydration 门；**不做认证** |
| `frontend/src/**` | Vue 页面、API 客户端、少量 Pinia（当前只有 theme） |
| `public/**` | 静态资产与 widget/vendor 单源（`sw.js` 为自注销清理桩，PWA 离线缓存已移至 appendix 分支）；`index.html`/`home.html`/`assets/` 是构建生成物 |
| `prisma/**` | schema + 迁移 + seed |
| `scripts/smoke/**` | 验收脚本；新脚本要登记到 `lib/manifest.ts` |

## 7. 已退役的拆分线（历史，不要按此执行）

2026-10 引入、2026-11-20 退役的服务拆分线已从仓库删除：`services/business`（Java 17 + Spring Boot）、
`services/ai`（Python + FastAPI）、nginx 网关与切流脚本、Flyway、split compose、`k8s/split.yaml`。
阶段 0～6 的实施手册与验收步骤不再保留独立页面，决策与删除范围见
[ADR-0010](adr/adr-0010-single-runtime-consolidation.md)。

其余历史材料：

- `docs/architecture/adr/adr-0008/0009`：superseded（按 ADR 编号规则保留原编号）。
- `docs/archive/**`：历史设计日志/路线图。
- `deliverables/service-split/**`：现仅保留前端重写 V1～V8 验收归档（本地文件）；拆分线 stage 1～6 / G1-G10 / 整合矩阵验收记录已于 2026-12-24 清理，可在本地文档库 `.git/knowledge-docs` 历史中回溯。
- `docs/ops/migration-baseline.md`：历史旧行审计口径与演示订阅收敛口径（一次性 `db:audit-legacy` 脚本与 `AUDIT_DATABASE_URL` 在实测归零后已于 2026-12-30 删除；运行时回填 `upgrade-legacy-stores.ts` 保留）；Flyway 收编流程已退役，不再是 schema 来源。

## 8. 可观测性栈与替换触发条件

当前使用自研轻量观测栈 `src/lib/observability/`（`log.ts` pino 结构化日志、`log-edge.ts` 代理轻量 JSON 日志、`trace.ts` 进程内 span/请求追踪、`metrics.ts` 指标环、`errors.ts` 错误上报、`redact.ts` 脱敏，约 1000 行）。它与“优先成熟框架”约定存在张力，登记为**待替换**；出现以下任一触发条件时评估整体替换为 OpenTelemetry + 成熟后端（如 Grafana/Tempo/Loki、Sentry 或托管 APM），在此之前不引入新的观测框架：

- `span` 数量或日志量超出进程内环形缓冲/单进程追踪能力（需要跨进程、跨实例的分布式追踪或长期指标存储）；
- 需要接入外部 APM/告警平台、链路采样、日志检索或合规审计留存（当前 `LOG_LOKI_URL` 仅为单点推送，`/api/admin/monitoring` 只有进程内快照）；
- 部署形态从 ADR-0011 的单副本单镜像变为多副本/多服务（`src/lib/observability/` 的内存 ring 与 trace context 无法聚合，替换为 OTel SDK + collector）；
- 需要按租户/用户维度做长期 SLI 计费或 SLA 报表。

替换时保持 `src/lib/observability/` 作为适配边界：业务侧只依赖 `log` / `trace` / `metrics` / `reportError` 接口，新后端通过适配层接入，并在 ADR 记录决策。

## 9. 新人勿踩

1. 不要 `git add .`（会带进 `.codebuddy/`）。
2. 不要删 `public/sw.js`（现为自注销清理桩，禁止恢复离线缓存拦截）、`kb_chunks`、Next API、Prisma。
3. 新增 store 字段改 `db/store-factories.ts`；`ensureStores` 和各 `store()` 都从这里取空形状，漏改只会在 DB 模式重启后暴露。
4. `src/proxy.ts` 不是认证中间件；认证在 route/lib。
5. 租户过滤不是自动的：`canViewKb/canEditKb` 等需要调用方显式传 workspace。
