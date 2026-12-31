# KnowledgeAI 🧠

> 上传文档 → AI 构建知识库 → 团队智能问答 → 自动生成调研报告。
> 一站式企业级 AI 知识平台。

## ✨ 核心功能

| 模块 | 功能 | 技术 |
| --- | --- | --- |
| 知识库 | 多格式文档上传 / 解析 / 切片 / 向量化（pgvector）/ 权限隔离与分享 | 队列异步解析（PDF/DOCX/XLSX/图片 OCR）+ 混合检索索引 |
| 智能问答 | 权限过滤的 RAG 检索 + SSE 流式引用 `[n]` 溯源 + 停止生成取消上游 + 联网搜索开关 | 多查询改写预算竞速 + 跨查询 RRF 融合 + 重排缓存 + BM25 降级 |
| 可控调研工作流 | 模板化调研流程（规划 → 并发检索 → 引用聚合 → 报告撰写）+ 版本快照 + 报告导出 | 确定性 DAG 执行器（并行 fan-out / 条件分支）+ SSE 进度 + Markdown/PPTX/OPML 与 PDF（打印 HTML，浏览器另存为 PDF）导出 |
| 团队协作 | RBAC 权限矩阵 / 邀请与成员管理（同级不可互管）/ 共享 KB 与成员授权可编辑 / 审计日志 / 实时状态与事件推送（在线成员 presence、KB 共览者 viewers、KB 变更与共享会话 SSE 推送；不含 CRDT 协同文档编辑）/ 文档级权限 + 临时分享链接 / 工作区数据隔离 + KB/文档 ACL + WorkspaceMember 成员角色（工作区切换） | 4 工作区角色 × 能力矩阵（继承式声明，`WorkspaceMember` 为成员/角色权威）+ 进程内事件总线与 SSE 实时推送（连接引用计数 + 心跳续期）+ 继承链权限 + 角色变更即时生效 |
| 移动端适配 | 响应式布局（375px 可用）/ 抽屉导航 / 相机拍照上传 | Element Plus 抽屉与响应式布局 |
| 全局搜索 | Cmd+K 命令面板 / 覆盖知识库·文档·对话·Agent 任务·设置 / 分类 Tab + 高亮 / 最近搜索 / 快捷操作 / 深链直达（会话·任务·设置区块·新建 KB） | 单端点内存检索（<100ms）+ 键盘导航 + localStorage 历史 |
| 对话体验 | Markdown 渲染（表格 / 代码块 / 一键复制 / `[n]` 引用 chip，html:false 净化）/ 点赞点踩 + 备注（负反馈降权检索闭环）/ 重新生成（不同温度·检索）/ 相关知识库推荐 / 会话归档与标签分组 | markdown-it 渲染（html:false 净化 + `[n]` 引用 chip 注入）+ 反馈持久化 + 2-gram 推荐打分（零新依赖） |
| 国际化 | 中 / 英双语切换（AppShell Globe + 设置页）/ 全站 UI 文案语言包（中英 key 对齐）/ 日期·数字本地化 / 语言偏好持久化（localStorage + cookie + 用户 profile） | i18next + i18next-vue 的 `useTranslation()`（共享单例；`ui-coverage.test.ts` 中英 key 对齐与前端源码非 `t()` 中文硬编码静态扫描零残留守卫） |
| 主题 | 系统 / 亮 / 暗三模式（跟随系统实时切换）/ 高对比度模式（WCAG AA）/ 主题切换动画 | CSS 变量令牌单源（frontend tokens.css）+ matchMedia 监听 |
| 应用监控 | 分布式追踪（API→RAG→LLM 全链路 span 树）/ QPS·错误率·延迟 P50/P95/P99 仪表盘 / LLM Token·成本·模型分布 / 前端+后端错误自动上报 Sentry | 自研 ALS 追踪 + 内存 SLI 存储 + Sentry Envelope 零依赖直投（SENTRY_DSN 门控） |
| 结构化日志 | JSON 结构化日志 / requestId 全链路串联（X-Trace-Id）/ 分级过滤 / 敏感字段自动脱敏（含嵌套）/ Loki 聚合 / 管理端日志查询 | pino（LOG_LEVEL / LOG_REDACT_KEYS / LOG_LOKI_URL 门控）+ Edge/浏览器同构适配 + /api/admin/logs |
| CI/CD | 7 个必需检查 job（quality：typecheck·迁移漂移校验·空库迁移重放·真库回归·lint·死导出·依赖审计·shellcheck·构建 / unit：单测+覆盖率门槛 / frontend：前端 typecheck·lint·vitest·build / integration：生产服务 API 接口套件 + 延迟门禁 / e2e：Playwright 根 + 前端双套件（生产单镜像）/ smoke / smoke-infra）+ 非必需 `compose-topology`（真实 app+worker+PG+Redis compose 拓扑验收，兼覆盖每个 PR 的完整生产 Dockerfile runner/deps 镜像构建）/ 三层测试 + 依赖漏洞审计（critical 阻断）/ 单镜像（Vue 页面 + Next API）GHCR 推送 / 单副本 compose 生产部署（`environment: production` 审批门在部署 job、`/api/health/ready` 就绪门、失败回滚上一镜像、秒级维护窗口） | Vitest（单测/契约按目录 ratchet + 真库 + HTTP 集成）+ Playwright（生产单镜像双套件）+ smoke + pnpm audit + buildx/GHCR + `scripts/deploy/deploy.sh` |
| 健康检查 | 存活探针（/api/health，与依赖解耦）/ 就绪探针（DB·Redis·LLM 连通性，不可用返回 503）/ 数据库检查 / 就绪失败自动告警（站内通知 admin + 日志 + Sentry）/ Docker·K8s 三探针配置 | 真实连通性探测（SELECT 1 / Redis connect / /models）+ 转移告警状态机（10 分钟重报去重） |
| 开放 API | OpenAPI 3.0 规范 + `/docs` 交互式文档（文档化公开子集 7 个 path，内部 `/api` route handler 共 99 个）/ 单 API 面 `/api/*`（API Key scope 强制）/ Webhook（kb.ready·agent.completed·usage.alert，HMAC 签名 + 队列重试 + 死信）/ 开发者门户（API 用量 + Webhook 管理 + Widget 嵌入） | zod 契约生成 OpenAPI + swagger-ui-dist + scope 校验 + webhook-deliver 队列 |
| 多模态解析 | 图片文档索引（Vision 描述 / OCR 回退）/ 图片 + 文本混合提问 / 视频字幕（srt/vtt）提取索引 | Vision content-parts + tesseract |
| AI 模型 | 导入外部 LLM / 连接测试 / 一键切换 | OpenAI·DeepSeek·Moonshot·硅基流动·Ollama |
| 用量与配额 | 问答 / Agent / 存储用量计量与 14 天趋势 / 工作区套餐静态配额（问答额度、KB/文档额度与成员席位上限，不含在线订阅计费）/ 分级限流与配额越限告警（usage.alert webhook） | UsageDaily / UserUsageDaily 写穿 + 工作区配额检查（`packages/shared/src/billing/plans.ts`）+ Redis 分级限流 |
| 系统管理 | 首屏直达核心指标 + Provider 状态；用户/配置/KB 监控/限流/审计折叠收纳 | Owner/Admin 后台（RBAC 守卫） |
| 安全隐私 | 2FA / 会话管理 / 登录历史 / GDPR 导出 / 加密存储 / 审计链 | 合规数据权利 + AES-256-GCM + 哈希链审计 |

> 实验特性（默认关闭，不在默认演示路径）：GraphRAG 图谱增强可在知识库设置中手动开启。

## 🛠 技术栈

- **前端**：Vue 3.5 + Element Plus + Vite 7（`frontend/` 单仓目录，pnpm workspace 包 `kai-frontend`，全量路由页面 + 首页 SEO 预渲染）
- **后端/API**：Next.js 16（Route Handlers + SSE 流式 + proxy 中间件限流；生产同镜像服务 `public/` 页面）
- **共享单源**：i18next / SSE / 格式化 / 主题模式 / swagger 配置都在 `packages/shared`，前端经 `@kai/shared` 别名引用（禁止拷贝）
- **样式**：Element Plus 主题适配 + CSS 变量设计令牌（`frontend/src/styles/tokens.css` 单源：系统 / 亮 / 暗 + 高对比度）
- **语言**：TypeScript 严格模式（前端 vue-tsc / 后端 tsc 双门禁）
- **生产适配**：LLM Provider（含运行时导入外部模型）/ Database / Storage / Rate Limit / Auth

## 🧭 架构文档与决策

仓库内公开收录 `docs/architecture/` 下的工程指南、当前运行形态、RAG/Agent 架构说明与 ADR（运维手册、个人工作笔记等保留在本地、不入库）：

- [工程上手指南（新人必读）](docs/architecture/engineering-guide.md)
- [当前运行形态（单一事实源）](docs/architecture/current-state.md)
- [RAG 引擎架构（解析/切片/索引/检索/权限过滤）](docs/architecture/rag-engine.md)
- [Agent 调研编排架构（模板驱动 DAG 执行器）](docs/architecture/agent-orchestration.md)
- [架构决策记录索引（ADR）](docs/architecture/adr/README.md)

## 🚀 快速开始

```bash
# 安装依赖
pnpm install

# 后端 API（:3000，演示模式无需任何环境变量）
pnpm dev

# 前端页面（另开终端，:5173，/api 经 vite 代理到 :3000）
pnpm -C frontend dev        # → http://localhost:5173

# 本地开发不需要 Docker：上面两条命令即完整环境（演示模式，数据不持久化）。
# Dockerfile / docker-compose*.yml 仅用于部署，见下方“Docker 部署”。

# 生产构建（单镜像：Vue 页面复制进 public + Next standalone API）
pnpm build
pnpm start                  # http://localhost:3000，页面与 /api 同源

# 代码检查
pnpm lint
pnpm -C frontend lint && pnpm -C frontend typecheck
```

## 🔑 演示账号

内存演示模式（未配置 `DATABASE_URL`）或显式执行演示种子后，可用以下 4 个演示账号登录（密码均为 `password123`），覆盖不同权限角色：

| 邮箱 | 角色 | 权限范围 |
| --- | --- | --- |
| owner@knowledgeai.dev | Owner | 全部权限（含管理后台） |
| admin@knowledgeai.dev | Admin | KB 管理 + 成员管理 |
| editor@knowledgeai.dev | Editor | KB 编辑 + 问答 + Agent |
| viewer@knowledgeai.dev | Viewer | KB 只读 + 问答 |

也可自行注册新账户（默认 Editor 角色）。注意：生产模式（`NODE_ENV=production`）默认不 seed 演示账号；数据库中若存在上述演示账号，应用默认拒绝启动（见下方 Docker 部署一节）。

## 🐳 Docker 部署

```bash
# 复制环境变量，并把 AUTH_SECRET 替换为随机值（openssl rand -hex 32）
cp .env.example .env.local

# 一条命令完成：建表迁移 + 单镜像页面/API(:3000) + worker（默认不写入演示账号）
# （migrate 一次性服务自动执行迁移；幂等，重复 up 不会产生重复数据）
docker compose up -d
# 需要演示账号与演示语料时，显式执行一次种子服务（opt-in，跑完即退出）：
# docker compose --profile seed up seed
# 生产注意：数据库中存在上述演示账号时应用默认拒绝启动（豁免变量见 .env.example）
# 页面与 API 同源：http://localhost:3000（镜像内已包含 Vue public/）
curl -s http://localhost:3000/api/health

# 单容器（应用自消费队列；页面与 API 同源）
docker build -t knowledgeai .
docker run -p 3000:3000 --env-file .env.local -e QUEUE_CONSUMER=web knowledgeai
```

**生产更新（单副本 compose 部署，脚本 `scripts/deploy/deploy.sh`）**：

- 开发/本机体验直接 `docker compose up -d` 即可（默认不 seed，演示种子走 `--profile seed` 显式触发）。
- 生产环境更新已推送到镜像仓库的预构建镜像时，通过 `KAI_IMAGE` 指定目标镜像（compose 的 `app`/`worker` 均支持 `KAI_IMAGE` 镜像名覆盖）运行 `scripts/deploy/deploy.sh`：脚本先运行一次性 `migrate` 服务执行数据库迁移，再 `docker compose up -d --no-build app worker` 替换容器，随后等待 `/api/health/ready` 就绪门通过；失败则回滚到上一镜像。
- 这是**单副本部署**，容器切换存在秒级维护窗口（非零停机）；数据库迁移需对旧版本代码向后兼容。CI 发布 workflow（`deploy-prod.yml`）同样为单副本部署，部署 job 挂 `environment: production` 审批门，缺少 `PROD_HOST` 配置会直接失败。

## 📁 项目结构

```
frontend/               # Vue 3 前端（全量路由页面承载）
├── src/
│   ├── views/          # 路由页面（auth/ settings/ share/ static/ 子目录；页面级 use*View.ts 按领域在 admin/ agent/ chat/ dashboard/ developer/ monitoring/ team/）
│   ├── components/     # 复用组件（按领域：admin/ agent/ app-shell/ chat/ developer/ kb/ marketing/ monitoring/ team/）
│   ├── api/            # 类型化 API 客户端（与 /api 契约一一对应）
│   ├── lib/            # domain/ 业务纯逻辑与状态、ui/ 展示、infra/ 事件流/i18n/错误上报
│   ├── stores/         # Pinia 状态（当前仅 theme）
│   ├── router/         # 路由表（页面深链接契约）
│   ├── layouts/ styles/ prerender/ types/
│   └── auto-imports.d.ts  # unplugin 生成，勿手改
├── e2e/                # 前端 Playwright 套件（CI e2e job）
└── dist/               # 构建产物（gitignored；由 pnpm build 复制到 public/）
src/
├── app/                # Next API：/api/** Route Handlers + 最小根 layout（生产同时服务 public）
├── proxy.ts            # Next 16 Proxy：trace id / CORS / 健康探针短路 / DB 水合 / 限流（不做认证）
└── lib/
    ├── rag/             # RAG 引擎（解析/切片/索引/检索/生成，全异步）
    ├── llm/             # LLM Provider（OpenAI 兼容 + 本地回退）
    ├── models/          # 外部模型管理（预设 + 连接测试 + 拉取列表）
    ├── kb/              # 知识库 + 文档/分享/处理管线
    ├── chat/            # 会话存储 + 问答 SSE 管线（ask.ts / ask-once.ts）
    ├── agent/           # 模板驱动的调研 DAG 工作流 + 报告导出
    ├── usage/           # 用量计量（问答/Agent/存储）与配额告警
    ├── external/        # 外部数据源（Web 搜索 + ArXiv + GitHub）
    ├── auth/            # 请求身份/守卫/JWT + 授权策略 policy.ts（RBAC 单源）
    ├── roles.ts         # 角色类型与展示标签
    ├── team/            # 成员名册(按 userId) / 团队资料 / 邀请 / 活动流 / KB ACL（非租户；租户见 workspace/）
    ├── workspace/       # 工作区（租户边界，成员/角色由 WorkspaceMember 承载）与套餐
    ├── api-keys/        # API 密钥与 scope 校验
    ├── security/        # 2FA/会话/隐私 + 安全审计（HMAC 链）+ SSRF/CORS
    ├── admin/ config/   # 管理端聚合服务 / 系统配置存储
    ├── db/              # Prisma 适配、水合 hydrate/*、写穿 persist/*、单行回源
    ├── queue/           # 后台任务队列（MemoryQueue / BullMQ + worker 处理器）
    ├── realtime/        # 进程内事件总线（SSE 推送）
    ├── observability/   # 日志/指标/追踪/错误上报/脱敏
    ├── http/            # 路由包装、body 校验、错误构造、proxy 规则、cookies
    ├── knowledge-graph/ # GraphRAG 实体图谱（可选实验，默认关闭）
    ├── upload/ storage/ email/ webhooks/ notifications/ openapi/ providers/ seed/ legacy/
public/                 # 静态资产单源（icons、widget、swagger-ui vendor；sw.js 为自注销清理桩）
prisma/                 # 数据库 schema + 迁移 + 种子
scripts/                # 运维与工具脚本（另有 gitignored 的 scripts/local/ 专放个人本地脚本，不入库、不进镜像）
├── smoke/              # 验收 smoke 套件（run-all.ts 分组调度，CI 的 smoke / smoke-infra 两个 job）
└── tools/              # 随仓库入库的工具（静态资源拷贝 / OpenAPI JSON 生成 / dead-exports / env-parity / frontmatter / 覆盖率目录统计等）
tests/                  # Vitest 集成层：integration/ HTTP API 集成 + db/ 真库回归（单测与源码同级；见工程上手指南测试矩阵）
e2e/                    # 根 Playwright 主流程套件（单个生产单镜像 next start webServer）
integrations/widget/    # Embeddable Widget 使用说明
```

## ⚙️ 生产化接入（配置即切换）

所有核心模块通过 Provider 适配层实现“配置即切换”。设置环境变量即启用真实服务，未配置则自动回退到本地演示模式。

| 模块 | 环境变量 | 真实服务 | 演示回退 |
| --- | --- | --- | --- |
| LLM 对话 | `OPENAI_API_KEY` `CHAT_MODEL` 或设置页导入 | OpenAI / DeepSeek / Ollama 等 | 本地抽取式生成 |
| 嵌入向量 | `OPENAI_API_KEY` `EMBEDDING_MODEL` | OpenAI text-embedding-3-small | 本地哈希嵌入 2048 维 |
| 数据库 | `DATABASE_URL` | PostgreSQL (Prisma) | 内存存储 |
| 文件存储 | `S3_ENDPOINT` `S3_BUCKET` | S3 / MinIO / R2 | 本地文件系统 |
| 限流 | `RATE_LIMIT_PER_MIN` `RATE_LIMIT_ANON_PER_MIN` `RATE_LIMIT_KEY_PER_MIN` `RATE_LIMIT_KB_PER_MIN` `RATE_LIMIT_AGENT_PER_MIN` `RATE_LIMIT_INTEGRATION_PER_MIN` `RATE_LIMIT_SHARE_PER_MIN` `RATE_LIMIT_AUTH_EMAIL_PER_MIN` | Redis 存储 + 固定 60s 窗口（分级：匿名/用户/API Key/KB/Agent/集成/分享/邮件触发端点） | 内存限流 |
| 外部数据源 | `TAVILY_API_KEY` `SERPAPI_KEY` `BRAVE_SEARCH_KEY` `GITHUB_TOKEN` | Tavily / SerpAPI / Brave / ArXiv / GitHub | 返回空列表（不伪造外部来源）；ArXiv 免费常开 |
| 密钥加密 | `AUTH_SECRET` | AES-256-GCM + HKDF（API Key / 模型 Key 密文落库，密码 PBKDF2） | 固定 dev key |

```bash
# 1. 复制环境变量模板
cp .env.example .env.local

# 2. 填写需要启用的 Provider（其余保持空则使用演示模式）
#    例如启用 OpenAI：
#    OPENAI_API_KEY=sk-...
#    CHAT_MODEL=gpt-4o-mini
#    EMBEDDING_MODEL=text-embedding-3-small

# 3. （可选）启用数据库（@prisma/client 已是依赖，无需额外安装）
npx prisma generate
npx prisma migrate deploy

# 4. 启动 — 已配置的 Provider 自动激活
pnpm dev
```

管理后台 `/admin` 首屏即可查看 Provider 状态与核心指标（其余面板点击展开）。

## 🧪 开发与测试门禁

本地提交前门禁（与 CI 对齐；`main` 受保护，走分支 + PR）：

```bash
pnpm lint && npx tsc --noEmit          # 后端 lint + 类型检查
pnpm check:dead-exports                # 导出卫生（全仓零引用/仅文件内使用的导出会失败）
pnpm -C frontend lint && pnpm -C frontend typecheck && pnpm -C frontend test
pnpm test:unit                         # vitest + 按目录覆盖率 ratchet（见 vitest.config.ts）
pnpm test:smoke                        # 验收 smoke 的 lib 组（现仅 test-parser；其余分组见 tsx scripts/smoke/run-all.ts --help）
pnpm test:db                           # 真库回归（需 DATABASE_URL，无库时整体 SKIP）
pnpm verify:migrations                 # 空库重放迁移 + 破坏性语句扫描（需 DATABASE_URL）
pnpm test:integration                  # API 接口集成套件（需先启动 :3000 服务）
pnpm test:e2e                          # Playwright 根套件（前端套件：pnpm -C frontend test:e2e）
```

测试代码按职责与命名分三套，避免混淆：

| 套件 | 路径 / 命名 | 日常命令 | 说明 |
| --- | --- | --- | --- |
| 单元 / 组件测试 | `src/lib/**/*.test.ts`、`frontend/src/**/*.test.ts` | `pnpm test:unit`、`pnpm -C frontend test` | Vitest 同级放置，随源码一起类型检查与覆盖率 ratchet |
| HTTP API 集成 / 端到端 / 延迟门禁 | `tests/integration/**/*.test.ts`、`scripts/performance/load.mjs`、`e2e/*.spec.ts`、`frontend/e2e/*.spec.ts` | `pnpm test:integration`、`pnpm test:e2e`、`pnpm test:perf` | API 集成是 Vitest，打 `KAI_TEST_BASE`（默认 :3000 生产服务）；Playwright 只打生产单镜像 `next start`，由配置自动拉起 |
| 验收 smoke | `scripts/smoke/test-*.ts`（仅 `lib` / `limits` / `infra` 三组） | `pnpm test:smoke`、`npx tsx scripts/smoke/run-all.ts --group <g>` | 新脚本必须登记到 `scripts/smoke/lib/manifest.ts`；只保留 `test-parser`（真 OCR/格式）、`test-rate-limit`（限流阶梯）与 `infra`（真外部协议），`http`/`ui` 组已退役并迁入 Vitest/Playwright |

按改动类型选**最小必跑**（完整版见[工程上手指南](docs/architecture/engineering-guide.md)）：

| 你改了什么 | 最小必跑 |
| --- | --- |
| 任意提交前 | `pnpm lint && npx tsc --noEmit`（前端改动加 `pnpm -C frontend lint && pnpm -C frontend typecheck`） |
| `src/lib/**` 业务逻辑 | `pnpm test:unit`（或 `npx vitest run <path>`） |
| 前端组件 / composable / 文案 | `pnpm -C frontend test` 与 `pnpm test:unit`（含 i18n UI 覆盖守卫） |
| API 路由 / 契约 / 权限 | 对应 `*-route.test.ts`、`authz-matrix.test.ts`；需要真实服务时跑 `limits`（默认限流服务）或 `infra` smoke 组 |
| 落库字段 / 迁移 | `npx prisma migrate dev --name <desc>` → `pnpm verify:migrations` → `pnpm test:db`（需 `DATABASE_URL`） |
| 页面主流程 | `pnpm test:e2e` 与 `pnpm -C frontend test:e2e` |
| 限流 / Redis / 队列 / 存储 | `npx tsx scripts/smoke/run-all.ts --group <limits\|infra>`（`limits` 需在默认档位服务上单独跑） |

- 生产镜像构建（`Dockerfile`）在 `pnpm build` 之前显式执行 `tsc --noEmit` 与 `vue-tsc`：`next.config.ts` 关闭了 `next build` 内嵌类型检查以省时，类型门禁由 CI 与镜像构建两道承担。
- schema 变更必须用 `npx prisma migrate dev --name <desc>` 生成迁移（CI 有漂移检查）；新增环境变量需同步 `.env.example`。
- API 错误响应统一 `{ error, code }`：服务端用 `src/lib/http/errors.ts` 的 `apiError()` / `apiUnauthorized()` 等构造，错误码目录在 `packages/shared/src/errors.ts`（文案在 `apiError.*`，中英各一份）；前端 `localizeApiError()` 按 code / HTTP 状态本地化，英文界面不再回显服务端中文 `error`。

## 📏 离线评测

仓库内置可复现、**离线零网络**的检索质量、ACL 隔离与提示注入评测套件（`evals/`，详细口径与限制见 [evals/README.md](evals/README.md)）：

```bash
pnpm eval:offline                 # 本地复算 7 组指标并刷新 evals/results/latest.{json,md}（无需 API key）
npx tsx evals/run.ts --check       # 与提交的基准结果比对确定性指标漂移（1e-6）并强制校验零越权泄漏
```

- **语料**：30 篇合成/真实解析 PDF 文档、135 个 chunk、84 条黄金查询（`semantic` 28、`table` 14、`pdf_structured` 14、`no_answer` 12、`cross_acl` 8、`prompt_injection` 8），向量来自真实预训练 `intfloat/multilingual-e5-base`（768 维，非哈希向量）。
- **离线实测（64 条 GT 非空检索项）**：7 组 `cross_acl_leak_count` 全为 0；Recall@10 在本小规模语料上饱和为 1.0000，排序指标更能区分方案——MRR 为 `bm25` 0.9336、`vector` 0.9714、`hybrid` 0.9805、`hybrid_rewrite` 0.9883、`hybrid_rerank` 1.0000（`nDCG@10` 依次 0.9471 / 0.9772 / 0.9834 / 0.9892 / 1.0000）。P1-6b 起未列出候选按原序补尾，重排组平均返回条数由 4.20 恢复为 9.92，`citationSupportRate` 由小分母虚高的 0.8349 回落为与候选池 top-5 一致的 0.2115。
- **GraphRAG 结论**：`graph_on` 相比 `graph_off` 的 Recall/MRR/nDCG 增量均为 0（仅重排 2 条列表的内部顺序、未改变 GT 位置），支持维持默认 `graphRag: false`。
- **真实在线流式归档（一次性录制，离线报告直接引用，不重打网络；录制于 P1-6b 重排/生成治理改动之前，未重跑）**：`sensenova-6.9-flash` 在 36 条代表性查询上 36/36 成功，TTFT p50 2591.45 ms / p95 4569.37 ms，平均 token 用量 input 584.47 / output 100.64，参考定价估算成本合计约 $0.00533；真实拒答准确率 1.0000（24 有答案 + 12 无答案/越权），6 次注入测试中 4 次上下文含注入载荷但 0 次命中 canary。默认不启用 CI Recall 阈值硬门禁，只提供漂移与零泄漏校验。

## 📄 文档

- **API 文档**：启动后访问 `/docs`（Swagger UI），原始规范为 `GET /api/openapi.json`。注意口径：OpenAPI 文档化的是公开 API 子集（`src/lib/openapi/spec.ts` 中 7 个 path），不是全部内部接口——仓库内部 `/api` 的 route handler 实测为 99 个（`git ls-files 'src/app/api/**/route.ts' | wc -l`），前端页面与内部管理均走这套内部路由。
- **随仓库公开的架构文档**：`docs/architecture/` 下的[工程上手指南](docs/architecture/engineering-guide.md)、[当前运行形态](docs/architecture/current-state.md)、[RAG 引擎架构](docs/architecture/rag-engine.md)、[Agent 调研编排架构](docs/architecture/agent-orchestration.md)与 [ADR](docs/architecture/adr/README.md) 随仓库公开维护。
- **不入库的本地文档**：运维手册（`docs/ops/`）、个人工作笔记（`docs/archive/`、`docs/agents/`）、`AGENTS.md` 与 `scripts/local/` 个人脚本仅作本地工作配置，已 gitignore，不随仓库分发。

## 🤝 项目性质与 AI 协作说明

- 这是**个人独立项目**（独立开发者作品，非多人团队商业交付物）。
- 开发过程中使用 AI Coding 工具辅助生成与重构代码、测试和文档；本人负责架构取舍、代码审查，并在本地执行真实 PostgreSQL、Docker compose 拓扑与 CI 门禁验证。
- 仓库 `main` 分支采用**分支 + PR + 7 项必需状态检查**保护，但维护者为**单人维护（solo maintainer，required approvals = 0）**：PR 中出现的 bot / AI 评论属于工具反馈，**不是人工 approve**。对外介绍或面试时不应把它描述为“团队多人 Code Review”或高可用多活生产系统；运行时架构边界见上文单副本内存读真源说明与 [ADR-0011](docs/architecture/adr/adr-0011-single-replica-boundary.md)。

## 📜 许可

[MIT License](LICENSE)
