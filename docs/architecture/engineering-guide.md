---
title: 工程上手指南（新人必读）
description: 6 个必须先掌握的心智模型、模块地图、目录与命名约定、按改动类型选测试的矩阵
type: explanation
category: architecture
level: L1
version: 1.0.0
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-31
review_interval: 90
status: published
related:
  - current-state.md
  - rag-engine.md
  - agent-orchestration.md
  - adr/README.md
---

# 工程上手指南

> 先读本页和 [current-state.md](current-state.md)，再读 [RAG 引擎](rag-engine.md)、[Agent 编排](agent-orchestration.md)与对应 ADR。运维手册、个人工作笔记等文档只在本地维护，不进仓库。
> 本页只写当前代码的不变式；与旧注释/旧文档冲突时以代码与本页为准。

## 1. 六个必须先记住的心智模型

1. **内存是读真源，PostgreSQL 是恢复副本**（ADR-0001）。读永远走 `globalThis` 上的内存 store；多数业务写先改内存，再异步 `persistX()` 写穿。**先 DB 后内存的例外**：删除（P0-6，含 KB/文档删除编排，失败抛错返回 5xx）以及 C1 的 `WorkspaceMember` 成员/角色新增、变更与移除（成员写先落库成功再改内存，失败即失败，避免权限半生效）。用户身份关键写（注册、资料/改密、角色/封禁、重置与验证令牌、OAuth 绑定，ADR-0013）也已改为先 DB 后内存：`persistUser` 失败直接抛错（接口返回 503，冲突返回 409），并以 `User.version` OCC（`updateMany` 条件更新）+ 进程内按用户写锁防并发覆盖与令牌重放；`UserSecurity`（2FA/会话/隐私，`persistSecurityState`）同样已改为先 DB 后内存，使用 `UserSecurity.version` OCC（`updateMany` 条件更新 / `expectedVersion: 0` 新建行）+ 进程内按用户写锁，DB 失败抛错由路由返回 503、OCC 冲突返回 409；仅 `lastLoginAt`（3 次有限重试后仅记日志）保留 RPO ≠ 0 边界。
2. **`src/proxy.ts` 不是认证层，也不阻塞等待水合**。它做 trace id、CORS、健康探针短路（`/api/health`、`/api/health/ready`、`/api/health/db` 精确路径直通）、水合就绪门与全局限流；认证在每个 Route Handler / `src/lib/auth/guard.ts`。DB 模式下 `__KAI_HYDRATE_STATE__.status !== "ready"` 时，proxy 非阻塞触发 `startBackgroundHydration()` 并对业务请求立即返回 503（`service_unavailable` + `Retry-After`），**限流豁免路径同样不绕过就绪门**；无 `DATABASE_URL` 的 demo 模式 `ready` 恒为 true，不受此门影响。认证在每个 Route Handler / `src/lib/auth/guard.ts`。限流豁免规则在 `src/lib/http/proxy-rules.ts`，不要改回前缀匹配。
3. **租户（workspace）过滤不是自动的**。每个涉及数据的请求都要显式校验 `workspaceId` 与权限；决策规则集中在 `src/lib/auth/policy.ts`，不要再在路由里手写角色数组或直接比较 owner。
4. **`Workspace` 是租户，`WorkspaceMember` 是成员与角色的唯一权威，`Team` 不是**。成员与角色由 `WorkspaceMember(workspaceId, userId, role)`（`src/lib/workspace/member-store.ts`，`__KAI_WORKSPACE_MEMBER_STORE__`）承载：`resolveWorkspace/workspaceOf/listWorkspaces/addWorkspaceMember/removeWorkspaceMember` 均读它，`Workspace.ownerId` 恒为 `owner`；`Workspace.memberIds` 只是派生的内存镜像。`User.role` 是全局平台角色（`owner/admin` = 平台超管），`RequestUser.role` 是目标工作区角色，`RequestUser.platformRole` 是全局平台角色；`/api/admin/**` 通过 `authorize(req, { platform: true, ... })` 按平台角色鉴权，`/api/auth/me` 同时返回 `role`（工作区角色）与 `platformRole`。成员管理唯一入口为 `/api/workspaces/members`（GET/POST/PATCH/DELETE，按邮箱入参映射 userId），角色变更/移除先落库再改内存，且**绝不改写 `User.role`**。`Team`（`src/lib/team/store.ts`）只保留成员名册投影 / 邀请与团队活动审计 + KB 授权（`kbAccess`、`kbMemberRoles` 以 userId 为键），不决定租户成员或工作区角色；旧 `Workspace.members` DB 列不再写入，仅由迁移/水合一次性回填兼容。工作区角色仍保留四层 `owner/admin/editor/viewer`。
5. **持久化实体要同时改 5 处**：`prisma/schema.prisma`（+迁移）→ 内存形状（`store.ts` 与 `src/lib/db/store-factories.ts`）→ `src/lib/db/persist/*`（按领域分文件，barrel `persist.ts` 汇总）→ `src/lib/db/hydrate/*`。漏一处只会在“DB 模式重启后”暴露。全量进程全局状态（`__KAI_*` 槽）分类见 `src/lib/db/store-registry.ts`：`db` 会恢复、`memory` 是显式内存态（如 `kb-share.ts` / `doc-share.ts` 分享链接 `__KAI_KB_SHARE_STORE__` / `__KAI_DOC_SHARE_STORE__`、上传会话 `__KAI_UPLOAD_STORE__`、用量告警去重 `__KAI_USAGE_ALERT_STORE__`、登录/2FA 锁定计数 `__KAI_LOGIN_LOCKOUT__` / `__KAI_2FA_LOCKOUT__`，重启即失）、`process` 是运行时设施/缓存；新增全局槽必须登记（`store-registry.test.ts` 守卫）。
6. **加载入口按语义区分**：`hydrateFromDb()`/`ensureHydrated()` 启动一次性全量水合（单飞 Promise，跨 proxy 与 Route Handler bundle 共享 `globalThis.__KAI_HYDRATE_STATE__`）；`load*FromDb()` 单行跨进程回源；`refreshDocsWithBackoff()` 轮询页的文档刷新退避。KB 删除编排（DB→向量→内存→文件/图谱/队列）在 `src/lib/kb/lifecycle.ts`，`kb/store.ts` 只做内存读写。
   - **水合状态机与就绪不变式（P1-2）**：状态为显式 `idle | running | ready | failed`（附 `attempt`、`startedAt` / `finishedAt` / `durationMs`、`lastError`、`nextRetryAt`、各域 `counts`）。`instrumentation-node.ts` 启动时在 Node runtime、非 `phase-production-build`、非 Vitest 下后台预热；`/api/health/ready` 在水合未 `ready`（含 `failed`）时返回 503（`status: "degraded"`，`Retry-After`），`ready` 后返回 200（`status: "ok"`），响应含 `hydration` 摘要（`lastError` 仅对平台管理员/owner 且 `?verbose=1` 暴露）。显式 `await ensureHydrated()` 失败必 reject（login / 2FA 路由捕获后返回 503），绝不静默成功。
   - **部分数据绝不可见**：分片/索引任务经 `runPool` 有界并发（`HYDRATE_CONCURRENCY` 默认 4、`HYDRATE_INDEX_CONCURRENCY` 默认 8，注意 pg Pool 默认 `max=10`），失败时先等在途 worker 全部 settle，再把全部内存 store 重置为空工厂并清除 BM25 / 向量 / 父块映射全局索引槽，随后进入 `HYDRATE_RETRY_BACKOFF_MS`（默认 10s）退避；退避内后台 kick 不重试，`ensureHydrated()` 直接 reject。大数据表走 keyset 游标分页（`HYDRATE_BATCH_SIZE` 默认 1000），`team` / `workspace` / `workspaceMembers` 共享一次 `User` 分页快照，`hydrateWorkspace` 严格以 DB `Workspace` 行为准（demo `ws_default` 种子只在 `!isDbEnabled()` 时进 store），`hydrateTeam` / `hydrateInviteReservations` 的 DB 错误直接上抛。容量实测见 [capacity-benchmark.md](capacity-benchmark.md)。

## 2. 请求与模块地图

```text
Vue (frontend/src, :5173 dev / public/ in prod)
  └─ /api/** ─ next proxy.ts (trace · CORS · hydration readiness gate · rate limit)
                 └─ src/app/api/**/route.ts (auth / 权限 / 限流 / 校验 / 响应)
                      └─ src/lib/**（业务编排）
                           ├─ */store.ts      内存仓储（读真源）
                           ├─ db/persist|hydrate  写穿 / 启动水合 / 单行回源
                           ├─ rag/ chat/ agent/  检索、问答、调研编排
                           └─ queue/           后台任务（MemoryQueue / BullMQ）
```

| 目录 | 职责 | 入口文件 |
| --- | --- | --- |
| `src/lib/db/` | Prisma 适配、水合状态机（`hydrate.ts`：启动全量）、单行回源（`hydrate/load.ts`）、轮询退避（`hydrate/refresh.ts`）、写穿（`persist/*` 按领域分文件）、全局状态注册表 | `prisma.ts` `hydrate.ts` `persist.ts` `store-registry.ts` |
| `src/lib/auth/` `src/lib/roles.ts` | 会话 JWT（`kai-token` 为唯一用户会话；Auth.js JWE 仅作 OAuth 握手中转、bridge 用完即焚）、`resolveAuth`/`authorize` 统一鉴权入口、唯一授权策略 | `guard.ts` `policy.ts` `session.ts` |
| `src/lib/kb/` `src/lib/rag/` | KB 内存 store（`store.ts`：CRUD/OCC/权限事实，写操作走 `commitKb/commitDoc`）、删除编排（`lifecycle.ts`）、解析/切片/索引/检索/生成 | `kb/store.ts` `kb/lifecycle.ts` `rag/retriever.ts` |
| `src/lib/chat/` `src/lib/agent/` | 问答管线（`answer-pipeline.ts` 与 HTTP 无关；`ask.ts` 只做认证/SSE 适配；`ask-once.ts` 直接消费事件流）、Agent 工作流（`workflow.ts` 建图/检索/引用）、报告（`report.ts`）与任务编排（`orchestrator.ts`）/导出 | `chat/answer-pipeline.ts` `chat/ask.ts` `agent/orchestrator.ts` |
| `src/lib/team/` `src/lib/workspace/` | 团队资料与活动、租户与成员/套餐 | `team/store.ts` `workspace/store.ts` |
| `src/lib/security/` `src/lib/audit*` | 2FA/会话/隐私、防篡改安全审计、SSRF/CORS | `security/audit.ts` `security/ssrf.ts` |
| `src/lib/queue/` `src/lib/realtime/` `src/lib/observability/` | 后台任务、SSE 事件总线/在线状态、日志/指标/追踪 | `queue/index.ts` `realtime/bus.ts` `observability/trace.ts` |
| `frontend/src/` | `views/` 路由页、`components/<domain>/` 复用组件、`api/` 类型化客户端、`lib/{domain,ui,infra}` 分层、`stores/` Pinia | `router/index.ts` `main.ts` |
| `packages/shared/src/` | 前后端同构单源：请求契约(zod)、错误码、i18n、SSE、主题、格式化 | `contracts/*` `sse.ts` `errors.ts` |

## 3. 约定（改代码前扫一眼）

- **API**：一律用 `withRoute("METHOD /api/...", handler)` 包裹（唯一包装器，内含 trace/SLI；需要 trace 句柄时用 handler 第三参 `(req, ctx, trace)`）。身份与权限统一走 `authorize(req, { allowApiKey?, apiKeyScope?, permission?, minRole? })` 或 `resolveAuth`，**禁止**在路由内联角色数组、`requireRole` 或 `requireApiKeyScope`（`route-auth-guard.test.ts` 静态守卫）；能力名来自 `src/lib/auth/policy.ts`。知识库路由用 `loadKb(req, id, { mode?: "view"|"edit", rateLimit?, user? })` 统一 401/404/403/租户边界/限流。请求体用 `parseBody(req, Schema)` 校验，schema 放 `packages/shared/src/contracts/*` 并用 `z.strictObject` 显式声明字段；错误用 `src/lib/http/errors.ts` 构造 `{ error, code }`，错误码登记在 `packages/shared/src/errors.ts`。
- **前端**：UI 文案必须走 `t()`（i18n key 在 `packages/shared/src/i18n/messages/{zh-CN,en}.json`，两边对齐）；全局状态优先 Pinia（目前仅 theme），页面局部状态放 `views/` 下 `use*View.ts`；`frontend/src/lib/` 分 `domain/`（业务纯逻辑/状态）、`ui/`（展示）、`infra/`（运行时）；`unplugin` 会自动导入 `vue`/`vue-router`/`pinia` API 与 Element Plus 组件，见 `frontend/vite.config.ts`。
- **术语对照**：`知识库 = KB`（API 路径冻结为 `/api/knowledge-base`）；`文档 = doc`（库内单篇）；`工作区 = workspace`（租户，成员按 userId）；`团队 = team`（成员名册/审计/KB ACL，不是租户）；`成员身份 = userId`（内部唯一键；邮箱仅用于邀请占位与 API 边界兼容）；`安全审计 = security audit`（HMAC 链）≠ `团队活动 audit`（团队动态）；`store` 指内存仓储模块，不等同于 DB 表。
- **目录命名**：源码目录统一小写 kebab-case，优先完整语义单词（`api-keys/`、`knowledge-graph/`、`observability/`、`performance/`），避免 `apikeys` / `kg` / `obs` / `perf` 这类缩写；已登记术语（`kb` / `rag` / `llm`）保留。框架与契约固定目录（`src/app/api/**` 路由段、`[id]` 动态段、`prisma/migrations/**`、`__tests__`）不改名。
- **SSE 事件名冻结**：chat `sources/token/done/error`；agent `init/step/done/error/end`；KB 变更流契约见 `frontend/src/lib/domain/kb-events.ts` 顶部。不要重命名。
- **演示模式**：未配置外部依赖时自动回退本地实现（无 `DATABASE_URL` 即纯内存 + 种子数据）。Provider 开关与状态聚合见 `src/lib/providers/status.ts`。
- **问答与 Agent 管线**：问答从 `startAnswer(input)` 返回 `AnswerEvent` 流（`sources/token/done/error`），HTTP 层只做认证/解析/SSE 序列化；Agent 步骤动画默认不等待，需要演示节奏时设 `AGENT_PROGRESS_PACE_MS` 或传 `progressPaceMs`。

## 4. 按改动类型选测试

| 你改了什么 | 最小必跑 | 备注 |
| --- | --- | --- |
| 任意代码提交前 | `pnpm lint && npx tsc --noEmit` | 前端改动再加 `pnpm -C frontend lint && pnpm -C frontend typecheck`；导出卫生跑 `pnpm check:dead-exports`（CI quality 同门禁） |
| `src/lib/**` 业务逻辑 | 受影响文件的 vitest：`pnpm test:unit`（或 `npx vitest run <path>`） | 覆盖率按目录 ratchet，见 `vitest.config.ts` |
| 前端组件 / composable / 文案 | `pnpm -C frontend test` 与 `pnpm test:unit`（含 i18n UI 覆盖守卫） | 组件测试与源码同级 |
| API 路由 / 契约 / 权限 | 对应 `src/lib/**/*-route.test.ts`、`authz-matrix.test.ts`；跨路由真实服务链路跑 `pnpm test:integration`；需要默认限流或外部协议时跑 `limits` / `infra` smoke 组 | HTTP 集成测试位于 `tests/integration/`（Vitest，打 `KAI_TEST_BASE` 生产服务）；新 smoke 脚本必须登记到 `scripts/smoke/lib/manifest.ts` |
| 落库字段 / 迁移 | `prisma migrate dev` 生成迁移；`pnpm verify:migrations`（需 `DATABASE_URL`）；`pnpm test:db` | 无库时 `test:db` 整体跳过 |
| 页面主流程 / 权限 UI | `pnpm test:e2e`（根）与 `pnpm -C frontend test:e2e` | 两套 Playwright 均打生产单镜像 `next start`（`public/` Vue 页 + `/api/**`），CI 先完整 `pnpm build` |
| 限流 / Redis / 队列 / 存储 | 相应 smoke 分组：`npx tsx scripts/smoke/run-all.ts --group <limits|infra>` | `limits` 组需在默认档位服务上单独跑 |

**已退役的 lib smoke**（2026-12-22；断言已迁移/覆盖于对应单测，lib 组现仅保留 `test-parser`）：
- 第一批：`test-2fa`（↔ `security/{totp,qr,store}.test.ts` + `auth/session.test.ts`）、`test-chunker`（↔ `rag/chunker.test.ts`）、
  `test-conversation`（↔ `rag/conversation-context.test.ts`）、`test-hybrid-search`（↔ `rag/{hybrid-search,reranker,query-rewrite,retriever}.test.ts`）、
  `test-strip-html`（↔ `rag/parser.test.ts`）、`test-fallback`（↔ `auth/kb/admin` store 的 demo 内存模式单测）、`test-is-scanned`（↔ `rag/ocr.test.ts`）。
- 第二批：`test-agent-graph`（↔ `agent/graph.test.ts` + `shared/agent/templates.test.ts`）、`test-cleanup`（↔ `storage/cleanup.test.ts`）、
  `test-external-sources`（↔ `external/provider.test.ts` + `providers/status.test.ts`）、`test-i18n-coverage`（↔ `shared/i18n/messages/ui-coverage.test.ts`）、
  `test-logging-sink`（↔ `observability/log.test.ts` + `observability/redact.test.ts`）、`test-sentry`（↔ `observability/errors.test.ts`）、
  `test-routing`（↔ `kb/meta.test.ts` + `rag/parser.test.ts` + `rag/ocr.test.ts`）、`verify-imports`（↔ `rag/imports.test.ts`）。
- `test-parser` 保留为真实 tesseract / `.tessdata` 与各格式（PDF/XLSX/DOCX/OCR）的集成验收；OCR 分支逻辑已由 `rag/ocr.test.ts` 的 mock 单测覆盖。
- **2026-12-30 `http` / `ui` smoke 退役**：原 `http` 19 个与 `ui` 9 个 CDP 脚本与 Vitest 路由/库单测、Playwright 双套件大量重复，且在 CI 并行资源下放大耗时与抖动，已全部删除并清理专属辅助（`chrome.mjs`、`sdk-smoke-*`、`resolvePageBase`、runner 的 `--elevate`/`PAGE_URL` 逻辑）。删除前补了三处覆盖缺口：`src/lib/kb/global-search-route.test.ts`（`/api/search` 私有文档/跨租户/角色过滤）、`src/lib/kb/recommend-route.test.ts`（KB 推荐评分与排除当前库）、`src/lib/crypto.test.ts`（AES-256-GCM 往返/篡改/密钥轮换）。smoke 现只保留 `lib`（`test-parser`）、`limits`（`test-rate-limit`）与 `infra`（外部协议/独立实例拓扑）三组。

- **2026-12-30 C4 测试层统一**：测试收敛为三层——Vitest（单测/契约 + `tests/db` 真库集成 + `tests/integration` HTTP 集成）、针对生产构建单镜像的 Playwright E2E（根与 `frontend/` 均只跑 `next start`）、仅保留外部沙箱/真 OCR/限流阶梯的 smoke（`lib`/`limits`/`infra`）。`tests/api/api-test.mjs` 与 `tests/helpers.mjs` 已删除并迁移到 `tests/integration/api.test.ts`（`vitest.integration.config.ts`，无 coverage 阈值、60s 超时、文件串行）；旧的 `vite preview :4173` 与 `vite dev :5173` + `next dev :3000` E2E 拓扑同步退役。

**暂缓项与覆盖边界**：
- 变异测试（Stryker）登记为暂缓；触发条件：`auth` / `usage` 用例继续增长后仍出现漏出缺陷，再只对这两个目录接入。
- `src/lib/db/**` 行覆盖仍低于 P1 70 目标（当前实测约 44/43/75/27）：`persist/*` / `hydrate/*` 的语义主要由 `pnpm test:db` 的真实 PostgreSQL 集成覆盖，后续优先补真库用例而非堆 mock。

## 5. 已知坑与边界

- 生产固定单副本（ADR-0011）；内存读真源决定了多副本一致性问题，扩容前先满足 ADR 条件。
- `public/sw.js`（PWA 下线后的自注销清理桩，勿改回缓存壳逻辑）、运行时表 `kb_chunks`、Prisma 迁移目录不可删除；`public/index.html|home.html|assets/` 是构建生成物。
- 队列 job 类型增删：`src/lib/queue/interface.ts` → `handlers.ts` → `registerAllHandlers()`。
- 用户对话模型解析：`resolveChatConfig()` 在 `runWithUser(userId)` 上下文内先 `await ensureUserModelsFresh(userId)`（按 userId 查 DB，10s TTL + 单飞合并 + 2s 失败冷却，失败保留旧缓存），因此不执行 `hydrateFromDb()` 的独立 `worker.ts` 也能读取用户 DB 模型（API Key 落库加密，读回解密）再回退 env；embedding 配置固定走 env，不随用户模型变化（索引与查询必须同一向量空间）。
- 排障入口：`/api/admin/monitoring`（store 条目数/水合/回源/队列）、`/api/admin/logs`、`/api/admin/ratelimit`、`/api/health/ready`。
- 安全相关：SSRF 校验 `src/lib/security/ssrf.ts`；审计写入分安全审计（`recordAudit`）与团队活动（team store）两条线，别调错。
