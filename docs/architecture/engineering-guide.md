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

- **API**：一律用 `withRoute("METHOD /api/...", handler)` 包裹（唯一包装器，内含 trace/SLI；需要 trace 句柄时用 handler 第三参 `(req, ctx, trace)`）；label 必须是 `"METHOD /api/..."` 且与文件路径完全一致（含 `[param]` 原样参数名，不含文件末尾 `/route`），由 `src/lib/http/route-architecture.test.ts` 用 AST 静态强制（同测试还强制每个导出 HTTP 方法直接经 `withRoute` 导出、禁止手写 `{ error }` 原始 JSON 响应、必须命中鉴权/权限门函数或列入显式公开豁免表）。身份与权限统一走 `authorize(req, { allowApiKey?, apiKeyScope?, permission?, minRole? })` 或 `resolveAuth`，**禁止**在路由内联角色数组、`requireRole` 或 `requireApiKeyScope`（`route-auth-guard.test.ts` 静态守卫；成员管理 `members/route.ts` 另强制 `authorize()` 且禁止 `getRequestUser()` 绕行）；能力名来自 `src/lib/auth/policy.ts`。知识库路由用 `loadKb(req, id, { mode?: "view"|"edit", rateLimit?, user? })` 统一 401/404/403/租户边界/限流。工作区成员路由 `/api/workspaces/members` 必须先 `authorize()` 再按目标工作区校验 `WorkspaceMember` 成员关系与角色（owner-only 操作保持 owner 校验，其他管理操作走 `can(actorRole, "member.manage")` + `outranks`）。请求体用 `parseBody(req, Schema)` 校验，schema 放 `packages/shared/src/contracts/*` 并用 `z.strictObject` 显式声明字段；错误用 `src/lib/http/errors.ts` 构造 `{ error, code }`，`code` 收窄为 `packages/shared/src/errors.ts` 中 `API_ERROR_I18N_KEYS` 的 `ApiErrorCode` 联合类型（运行时校验用 `isApiErrorCode`，不要 `as` 强转）。
- **前端**：UI 文案必须走 `t()`（i18n key 在 `packages/shared/src/i18n/messages/{zh-CN,en}.json`，两边对齐）；全局状态优先 Pinia（目前仅 theme），页面局部状态放 `views/` 下 `use*View.ts`；`frontend/src/lib/` 分 `domain/`（业务纯逻辑/状态）、`ui/`（展示）、`infra/`（运行时）；`unplugin` 会自动导入 `vue`/`vue-router`/`pinia` API 与 Element Plus 组件，见 `frontend/vite.config.ts`。
- **术语对照**：`知识库 = KB`（API 路径冻结为 `/api/knowledge-base`）；`文档 = doc`（库内单篇）；`工作区 = workspace`（租户，成员按 userId）；`团队 = team`（成员名册/审计/KB ACL，不是租户）；`成员身份 = userId`（内部唯一键；邮箱仅用于邀请占位与 API 边界兼容）；`安全审计 = security audit`（HMAC 链）≠ `团队活动 audit`（团队动态）；`store` 指内存仓储模块，不等同于 DB 表。
- **目录命名**：源码目录统一小写 kebab-case，优先完整语义单词（`api-keys/`、`knowledge-graph/`、`observability/`、`performance/`），避免 `apikeys` / `kg` / `obs` / `perf` 这类缩写；已登记术语（`kb` / `rag` / `llm`）保留。框架与契约固定目录（`src/app/api/**` 路由段、`[id]` 动态段、`prisma/migrations/**`、`__tests__`）不改名。
- **SSE 事件名冻结**：chat `sources/token/done/error`；agent `init/step/done/error/end`；KB 变更流契约见 `frontend/src/lib/domain/kb-events.ts` 顶部。不要重命名。
- **演示模式**：未配置外部依赖时自动回退本地实现（无 `DATABASE_URL` 即纯内存 + 种子数据）。Provider 开关与状态聚合见 `src/lib/providers/status.ts`。
- **问答与 Agent 管线**：问答从 `startAnswer(input)` 返回 `AnswerEvent` 流（`sources/token/done/error`），HTTP 层只做认证/解析/SSE 序列化；Agent 步骤动画默认不等待，需要演示节奏时设 `AGENT_PROGRESS_PACE_MS` 或传 `progressPaceMs`。

**密钥分离与审计链硬化（P1-6）**：
- **HKDF 子密钥（`src/lib/keyring.ts`）**：AES、JWT、审计 HMAC 统一从主密钥 `AUTH_SECRET` 以 HKDF-SHA256（不同 `info`：`knowledgeai/p1-6/{aes-256-gcm,jwt-hs256,audit-hmac-sha256}`）派生 32 字节子密钥，不再直接用原值；`kid` 确定性取 `sha256("kai-kid:" + secret)` 前 16 hex（不单独配置，避免 kid 与主密钥漂移）；派生缓存按 secret 值作 key。新代码禁止拿 `getAuthSecret` 原值直接做 AES/HMAC 密钥。
- **轮换与 `AUTH_SECRET_PREVIOUS`**：可选逗号分隔旧主密钥列表；keyring = `[当前主密钥, ...previous]`。轮换时设 `AUTH_SECRET_PREVIOUS=<old>`：新写入立即用新主密钥，`kid` 匹配旧主密钥的 v2 数据可正常解开/验签。
- **密文格式（`src/lib/crypto.ts`）**：新格式为带前缀字符串 `v2.<kid>.<ivB64>.<tagB64>.<dataB64>`（`.` 不会出现在 base64 中，且 legacy 以 `{` 开头，零碰撞）；旧 JSON `{iv,data,tag}`（HKDF salt `knowledgeai`、info `encryption-key`）用当前+previous 主密钥尝试解密，legacy 明文仍透传；未设 `AUTH_SECRET_PREVIOUS` 时换 `AUTH_SECRET` 旧密文照旧抛错（fail-closed）。
- **JWT（`src/lib/auth/session.ts`）**：HS256 签名用派生 JWT key，protected header 带 `kid`；验证按 header `kid` 匹配 keyring 派生 key（未知 `kid` 拒绝）。宽限：无 `kid` 的旧 token 也尝试派生 key 与 legacy 原值 HMAC key（含 previous），有效期受原 `exp` 约束（会话 7d、预认证 5m），不会因升级或带 keyring 的轮换立刻踢下线。`kai-token` cookie 与 `resolveAuth` 语义不变。Auth.js 仅加密 10 分钟 OAuth 握手 JWE，`@auth/core` 内部已按 HKDF 派生 JWE key，故 `authjs.ts` 与 bridge `getToken` 保持传同一 `getAuthSecret` 原值（避免握手 cookie 解不开）。
- **审计 v2 链（`src/lib/audit-chain.ts` + `security/audit.ts`）**：纯逻辑放顶层 `src/lib/audit-chain.ts` 以免 `db/hydrate` 静态 import `security` 产生模块环。无 Prisma 迁移：`hash = "v2$<kid>$<seq>$<hmacHex>"`、`prevHash` = 前一条完整 `hash` 字符串、`seq` 从 1 起严格 +1（借 `hash`/`prevHash` 文本列落库，内存对象同时展开 `v/seq/kid` 字段）。HMAC 输入为 canonical JSON（key 字典序、显式 `null`/数字类型，覆盖 `v/seq/kid/prevHash` 及全部业务字段），修掉 `"|"` 拼接跨字段碰撞。旧 legacy 行仍按原 `"|"` HMAC（key 可为当前或 previous 主密钥）+ 多进程兄弟链接规则校验，不伪造 v2 签名；信任边界为升级后首条 v2 行的 `prevHash` 锚定其前驱 legacy 行。
- **截断锚点与删行检出（窗口 newest-first，s[0] 最新）**：模块级 window anchor 记录窗口首尾 `hash` 及尾部 `prevHash`/`seq`，在 `recordAudit`（含 cap 淘汰）、`trimAudit` 和 `hydrateAudit` 时重建。校验规则：① 所有行 HMAC 有效；② v2 行在非尾部位置必须 `prevHash === s[i+1].hash` 且与下一个 v2 行 `seq` 连续（legacy 非尾部 `prevHash` 必须在窗口内或为 GENESIS）；③ 若 anchor 有 `headHash`，`s[0].hash` 必须等于它（抓窗口首行删除）；④ 最老保留行 `prevHash === GENESIS`（v2 还须 `seq === 1`）或匹配 anchor 的尾部记录且 `__KAI_AUDIT_TRUNCATED__` 为 true 才合法截断（返回 `{ valid: true, truncated: true }`）；其余窗口内/首/尾删行返回 `valid: false`（附 `reason`）。`hydrateAudit` 拉 `maxEntries+1` 行，以最老保留行必须直接链接第 `maxEntries+1` 行（boundary witness）且 witness HMAC 有效为条件生成锚点，链接断裂则不设锚点使链判无效；纯 v2 按 `seq` 降序排，避免同毫秒 `createdAt` 打乱链接。已知固有限制：无外部锚点时，对 DB 与内存同时回滚最新头记录这类整链前缀重放不做超出哈希链能力的承诺；进程内窗口首删已由 head anchor 覆盖。

## 4. 按改动类型选测试

| 你改了什么 | 最小必跑 | 备注 |
| --- | --- | --- |
| 任意代码提交前 | `pnpm lint && npx tsc --noEmit` | 前端改动再加 `pnpm -C frontend lint && pnpm -C frontend typecheck`；导出卫生跑 `pnpm check:dead-exports`（CI quality 同门禁） |
| `src/lib/**` 业务逻辑 | 受影响文件的 vitest：`pnpm test:unit`（或 `npx vitest run <path>`） | 覆盖率按目录 ratchet，见 `vitest.config.ts` |
| 前端组件 / composable / 文案 | `pnpm -C frontend test`（含 v8 覆盖率 ratchet）与 `pnpm test:unit`（含 i18n UI 覆盖守卫） | 组件测试与源码同级；初始覆盖率门槛只统计 `frontend/vitest.config.ts` `coverage.include` 中的核心 composable / SSE 重连 / 权限态模块（门槛按实测减约 2 点，只升不降） |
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
- **路由 × 测试命中矩阵**：路由层不纳入根 v8 覆盖率分母（根覆盖率只统计 `src/lib/**`），改用静态架构门禁 + 命中矩阵治理。`pnpm exec tsx scripts/tools/route-test-matrix.ts` 重新生成 `scripts/tools/route-test-matrix.json`，`src/lib/http/route-test-matrix.test.ts` 校验其与当前路由同步并设直接映射数下限 ratchet（当前 99 个 route 文件 / 137 个 HTTP 操作，直接映射 91 个 = 66.42%，下限 90，46 个未直接映射项在 `unmappedOperations` 显式列出）。映射是静态启发式（路由 import 的 HTTP 方法导出 + 测试中的请求路径字面量），只代表「有测试直接引用/请求该路径」，不等同于该操作所有分支或权限路径已被运行时覆盖。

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

### LLM 调用治理（P1-6a，`src/lib/llm/governance.ts`）

`chatComplete` / `chatStream` 统一经过治理层（每次逻辑调用只解析一次 `resolveChatConfig()`，信号量/预算/重试均不因重试重复查库）；所有状态为模块内存态（非 `__KAI_*` 全局槽），单副本语义与 ADR-0011 一致，不跨进程共享。所有 env 默认值见 `.env.example` 的「LLM 调用治理」块，配置在每次调用时动态读取。

- **超时与重试**：`chatComplete` 每次尝试受 `LLM_TIMEOUT_MS`（默认 60000ms）墙钟约束，超时 controller 通过事件监听与调用方 `opts.signal` 联动，`finally` 摘除监听；传给 AI SDK 固定 `maxRetries: 0`，重试只由治理层负责。可重试错误：429、5xx、网络错误（TypeError fetch failed / `ECONNRESET` / `UND_ERR_*` / `AI_RetryError` 包裹的瞬时错误）与尝试超时；其余 4xx（400/401/402/403/404 等）不重试。退避为 `min(5s, base * 2^attempt)` 全抖动（`LLM_RETRY_BASE_DELAY_MS` 默认 300ms，最多 `LLM_MAX_RETRIES=2` 次），429 有 `Retry-After` 时优先（封顶 5s）。调用方 `signal` 一旦中止，在请求中或退避中均立即抛中止原因、绝不重试。
- **流式首 token 超时与不盲目重试**：`chatStream` 默认用 `LLM_STREAM_FIRST_TOKEN_TIMEOUT_MS`（缺省回退 `LLM_TIMEOUT_MS`）限制「吐出首个 delta 之前」的等待；首个 delta 一到即停掉计时器，健康的长流不会被整体墙钟截断（调用方 `signal` 仍全程即时生效）。**吐出 ≥1 个 delta 后绝不重试、绝不切 fallback**（避免重复计费与拼接错乱），直接记录并抛出错误；首 token 之前允许有界重试，以及主模型重试耗尽/熔断时按 `shouldTryFallbackModel` 切到 `LLM_FALLBACK_MODEL`（复用主 baseUrl/apiKey，仅尝试 1 次）。
- **熔断（key = `baseUrl|model`）**：连续「最终失败」达到 `LLM_BREAKER_FAILURE_THRESHOLD`（默认 5；调用方取消、预算拒绝与普通 4xx 不计入）断开，冷却 `LLM_BREAKER_COOLDOWN_MS`（默认 30000ms）内返回 `denied`：优先尝试 fallback，无可用 fallback 时抛 `LlmCircuitOpenError`（`code=llm_circuit_open`，不静默吞成 `""`）。冷却结束半开仅放行 1 个探测，探测在途时并发调用走 fallback 或快速失败；探测成功重置熔断器，探测失败立即重新冷却，取消探测不惩罚但释放探测名额。
- **并发信号量（全局 + 每用户共享队列）**：`LLM_MAX_CONCURRENCY`（默认 32，chatComplete 与 chatStream 共用）与 `LLM_USER_MAX_CONCURRENCY`（默认 8，key 为 `getCurrentUserId() ?? "anonymous"`）在首次网络尝试前一并获取、跨同一逻辑调用的重试持有（避免 size=1 时自死锁），外部 `finally` 释放。超限进入 FIFO 等待队列（不同用户间不互相头阻塞），等待超过 `LLM_QUEUE_TIMEOUT_MS`（默认 30000ms）抛 `LlmQueueTimeoutError`（`llm_queue_timeout`）并移出队列；排队期间调用方取消立即拒绝并移除。流式许可在流结束、报错及消费方提前 `return()`（SSE 断开）时均释放，提前结束同时中止上游流。
- **Token / 费用硬预算（UTC 自然日窗口，内存计数）**：`LLM_DAILY_TOKEN_BUDGET` / `LLM_USER_DAILY_TOKEN_BUDGET` / `LLM_DAILY_COST_BUDGET_USD` 默认 `0`（不启用）。启用后每次实际发起上游尝试前（含重试与 fallback 尝试）检查累计用量，已达/超过上限立即抛 `LlmBudgetExceededError`（`name=LlmBudgetExceededError`、`code=llm_budget_exceeded`）——**不会**因预算拒绝而静默返回 `""` 或转投 fallback；调用方需像处理其他非 HTTP 异常一样捕获并返回明确错误/SSE error。每次尝试结束后按 provider `usage` 累加一次（`usage` 缺失时按 `ceil(chars/4)` 估算），费用按 `LLM_PRICE_INPUT_PER_1M` / `LLM_PRICE_OUTPUT_PER_1M`（默认 2.5 / 10 USD/1M）折算。诚实边界：流中途报错或提前取消且 provider 未返回最终 `usage` 时，该次部分 token 不计入预算（下一次调用仍由已记录用量把关）；预算/熔断/信号量均在内存中，进程重启清零，跨副本需外部共享存储。演示模式（无模型配置）直接返回本地抽取/空串，不占用信号量、不触发熔断也不受预算拦截。
