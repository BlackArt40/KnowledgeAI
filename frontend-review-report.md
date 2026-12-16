# KnowledgeAI 前端存量代码审查报告

> 审查方式：**只读审查，未修改任何源码、未提交任何 commit**。  
> 审查对象：`main` 分支（工作区 HEAD 与 `main` / `origin/main` 同为 `bf761e1`）。  
> 审查范围：`frontend/src` 的 views、api 类型化客户端、Pinia store、路由，以及 `styles/` 与 Vite 构建配置；后端契约以 `src/app/api` 为准。

---

## 一、审查基线

| 项目 | 结果 |
| --- | --- |
| 分支 / 提交 | `bf761e1`（与 `main`、`origin/main` 一致） |
| 类型检查 `pnpm -C frontend typecheck` | 通过（`vue-tsc --noEmit`，无输出） |
| Lint `pnpm -C frontend lint` | 通过（无告警） |
| 单测 `pnpm -C frontend test` | 通过：14 个文件 / 51 个用例 |
| 构建 `pnpm -C frontend build` | 成功，1 条 chunk 体积告警（见 M-9） |
| 设计令牌单一来源 | `frontend/src/styles/tokens.css`；`--tint-*` 的数据侧镜像在 `frontend/src/lib/palette.ts`（有注释说明，属合理例外） |
| SSE 单一来源 | `packages/shared/src/sse.ts` 的 `consumeSseStream`（复用正确，见「通过项」） |

### 结论速览

| 维度 | 结论 | 主要问题 |
| --- | --- | --- |
| 设计令牌 | **部分被绕过** | 原始 `#fff` / `rgb()`、Tailwind 生色、超出圆角阶梯的字面量；缺少间距/字号令牌阶梯 |
| API 类型契约 | **存在功能级脱节** | 品牌色、工作台趋势、计费套餐 3 处后端已返回但前端未消费/读错层级 |
| SSE 流式 | **解析复用正确** | 但 Chat 流中断时缺少 `settled` 兜底，气泡会永久停在「生成中」 |
| Element Plus | **存在并行实现** | 自定义 badge/empty/skeleton/button 与 EP 组件两套并存；无 `el-form`、无 `el-tag`/`el-empty` |
| Vite / 性能 | **有 1 条构建告警** | 主 chunk 532 kB、EP 全量 CSS 409 kB；流式 markdown 每 token 全量重解析 |

---

## 二、高严重问题

### H-1 工作区品牌色刷新后丢失，团队成员始终看不到

- **位置**
  - `frontend/src/stores/theme.ts:26`：状态初始值固定为 `DEFAULT_BRAND_COLOR`
  - `frontend/src/stores/theme.ts:40-48`：注释声明待接入 `workspace.brandColor`，但 `init()` 仍无条件 `applyBrandColor(this.brandColor)`（默认 indigo）
  - `frontend/src/components/ThemeSettings.vue:60`：只有用户手动点选色块时才应用并写库
  - `frontend/src/api/workspaces.ts:14-18`：`WorkspaceList` 未声明后端返回的 `currentBrandColor`
  - `src/app/api/workspaces/route.ts:36-41`：后端实际返回 `currentBrandColor`
- **问题**：全仓只有 `theme.ts` 与 `ThemeSettings.vue` 调用 `applyBrandColor`；除设置页手动点选外，没有任何地方把工作区已保存的品牌色应用到全局。`theme.ts:40` 的注释也明确写着「V2 工作台接入 workspace.brandColor 后由设置页调用（P4-3 契约不变）」，但实际只完成了**写路径**（`ThemeSettings.vue:60` 点选即写库），**读路径**缺失：页面每次加载都由 `theme.init()` 覆盖回默认 indigo，因此 owner 保存后刷新即失效，其他成员从未生效。
- **影响**：工作区品牌色（后端已提供 `currentBrandColor`）在真实刷新/跨设备场景下等于不可用；与 `tokens.css` 的品牌令牌体系脱节。
- **建议**：在 `AppShell` / `App.vue` 的 `refreshWorkspaces()` 完成后读取当前工作区 `brandColor`（或扩展 `WorkspaceList.currentBrandColor`）并调用 `theme.setBrandColor()`；`theme.init()` 只负责默认值与系统主题订阅。

### H-2 工作台「用量趋势」恒为空态

- **位置**
  - `frontend/src/views/DashboardView.vue:36`：把 `/api/usage` 响应声明为 `usage?: { qaUsed, qaLimit, trend }`
  - `frontend/src/views/DashboardView.vue:42-47`：读取 `usageRes.usage.trend`
  - `src/app/api/usage/route.ts:54-73`：`usage` 是工作区聚合（无 `trend`）；趋势在 `userUsage.trend`
- **问题**：后端 `usage` 对象只含 `workspaceId / qaUsed / qaLimit / storageUsed / storageLimit / agentTasks / agentLimit / kbCount`，`trend` 实际挂在 `userUsage`。前端读错嵌套层级，`trend` 永远是 `[]`。
- **影响**：`UsageChart` 始终显示空态（`UsageChart.vue:15` 的 `hasData` 为 false），工作台核心图表失效；同时该本地类型与 `api/billing.ts` 的 `WorkspaceUsage` 重复且已漂移。
- **建议**：改为读取 `usageRes.userUsage.trend`；直接复用 `fetchUsage()` 与 `WorkspaceUsage` 类型（`frontend/src/api/billing.ts:63`），删除 Dashboard 内自建响应类型。

### H-3 计费页展示的是「个人订阅」，与工作区套餐不一致

- **位置**
  - `frontend/src/api/billing.ts:8-13`：`BillingData` 未声明后端返回的 `workspace`
  - `frontend/src/views/BillingView.vue:69-72`、`:108-120`：套餐名/套餐卡取 `data.subscription.plan`
  - `src/app/api/billing/route.ts:14-27`：后端同时返回 `workspace.plan` 与 `workspace.usage`
  - `src/lib/billing/store.ts:132-136`：`getSubscription(userId)` 是**按用户**默认 free 的订阅
- **问题**：多租户升级写的是 `workspace.plan`（项目注释也已明确），但计费页仍以 `subscription.plan` 渲染。付款人之外的工作区成员会看到「免费版」，与侧栏、工作台读取的工作区套餐互相矛盾；`workspace` 字段被静默丢弃。
- **影响**：团队协作场景下计费信息错误，可能误导用户重复购买或误判配额。
- **建议**：扩展 `BillingData` 增加 `workspace: { id; name; plan; usage }`，套餐卡以 `workspace.plan` 为准；`subscription` 仅用于状态/周期/账单。若后端语义确为「工作区订阅」，则后端也应把 `getSubscription(workspace.ownerId)` 或工作区订阅作为唯一来源，前后端统一口径。

---

## 三、中严重问题

### M-1 Chat SSE 流被截断时气泡永久停在「生成中」

- **位置**：`frontend/src/views/ChatView.vue:437-481`（`consumeSseStream` 正常返回后没有终态校验）；对照 `frontend/src/views/AgentView.vue:159`、`:202` 已有 `settled` 兜底
- **问题**：只有当 `done` / `error` 事件到达时才把 `streaming` 置 false。若代理截断、服务端异常关闭或流自然结束但缺少 `done`，`consumeSseStream` 会正常 resolve，消息永久保留 `streaming: true`，用户看到光标一直闪烁且无错误提示。
- **建议**：沿用 AgentView 的 `settled` 标志：流结束后若未收到 `done`/`error` 且非用户主动中止，补齐错误文案并 `streaming: false`。

### M-2 KB 设置保存绕过乐观锁（OCC），并发编辑会静默覆盖

- **位置**：`frontend/src/views/KbSettingsDialog.vue:23-32`（`patchKb` 只传 `name/desc`）；`frontend/src/api/kb.ts:119-121`；后端 `src/app/api/knowledge-base/[id]/route.ts:69-86` 支持 `baseVersion`
- **问题**：后端在 `baseVersion` 缺失时直接覆盖（`src/lib/kb/store.ts:434`），而设置弹窗明明持有 `props.kb.version` 却没有上传。后保存者会静默覆盖先保存者的改名/描述，且不会触发 409 提示。
- **建议**：`patchKb` 入参带上 `baseVersion: props.kb?.version`；捕获 409 后读取 `body.currentVersion` 提示「已被其他成员修改」并刷新详情。`KbDoc` 的正文保存（`KbContentEditor.vue:103`）已经这样处理，可复用同一交互。

### M-3 「当前角色强制 2FA」提示被硬编码为 false

- **位置**：`frontend/src/views/settings/SecurityTab.vue:24`（`const twoFactorRequired = false`）、`:178`（据此渲染告警）；`frontend/src/api/security.ts:37-42` 的 `SecurityState` 未声明该字段；后端 `src/app/api/security/route.ts:15` 已返回 `twoFactorRequired`
- **问题**：后端按角色计算并返回 `twoFactorRequired`，前端类型把它丢弃后又用常量 `false` 兜底，导致强制 2FA 的提示条永远不会显示。
- **建议**：`SecurityState` 增加 `twoFactorRequired?: boolean`，`SettingsView` 透传给 `SecurityTab` 的 props，删除硬编码常量。

### M-4 分享页把 429 / 未知错误统一显示为「链接不存在」

- **位置**：`frontend/src/views/share/ShareDocView.vue:28`、`:46`；`frontend/src/views/share/ShareKbView.vue:32`、`:51`；错误体见 `src/lib/rate-limit.ts:439-452`
- **问题**：`e.code` 为空时一律回退 `"notFound"`。分享接口被限流时返回的是 429 `{ error, retryAfter, dimension }`（无 `code`），用户会看到「链接不存在或已撤销」，而不是「请求过于频繁，请稍后再试」；500/网关错误同样被误报为 404。
- **建议**：按 `ApiError.status` 分支：404 → notFound，401 → needPassword，410 → expired，403 → exhausted，429/5xx → 独立文案（可展示 `retryAfter`）。同时把 `ShareErrorCode` 与后端 code 列表做成共享常量，避免新增 code 时模板索引越界。

### M-5 设计令牌颜色被绕过：原始白/黑与 Tailwind 生色散落

- **位置**
  - `frontend/src/views/CheckoutView.vue:424-435`：`rgb(16 185 129)` / `rgb(14 165 233)` / `rgb(139 92 246)`，本应使用 `--tint-emerald` / `--tint-sky` / `--tint-violet`（`tokens.css:79-88`）
  - `frontend/src/views/HomeView.vue:627`、`:639`、`:653`、`:804-805`、`:849-852`、`:925-926`、`:994-999`：反面色面上大量 `rgb(255 255 255 / …)` 与 `color: #fff`
  - `frontend/src/layouts/AuthLayout.vue:110-111`、`:144-172`：同样的原始白色透明叠层
  - `frontend/src/views/settings.css:200`、`frontend/src/views/auth/TwoFactorEnrollView.vue:266`：二维码容器 `background: #fff`
- **量化**：`color: #fff` 31 处、`rgb(255 255 255 …)` 24 处；而 `var(--primary-foreground)` 只有 15 处。`tokens.css:96-99` 已提供 `--primary-on-inverse` / `--success-on-inverse` / `--border-on-inverse`，但营销/认证页没有使用。
- **影响**：主题、高对比度、品牌色切换无法统一传导；二维码白底属功能性需求，但以字面量存在，后续做暗色/主题实验时容易被误改。
- **建议**：品牌主色上的 `#fff` 一律换 `hsl(var(--primary-foreground))`；反面色面补充 `--foreground-on-inverse` / `--border-on-inverse-subtle`（或复用现有 `*-on-inverse`）；Checkout 支付图标改用 `--tint-*`；二维码白底提取为 `--qr-surface` 之类的语义令牌并注释原因。

### M-6 缺少间距 / 字号令牌阶梯，硬编码规模大

- **位置**：`frontend/src/styles/tokens.css` 覆盖了色彩、圆角（`:18-29`）、顶栏高度、阴影与缓动，但没有 spacing / font-size 令牌；`frontend/src/styles/utility.css`、各 view scoped style 全部直接写 px
- **量化**
  - 间距类声明（`padding` / `margin` / `gap` 含 px）：约 **1070 处**
  - `font-size: <n>px`：约 **573 处**，共 **24 种**取值（9 / 10 / 11 / 12 / 13 / 14 / 15 / 16 / 17 / 18 / 19 / 20 / 22 / 24 / 26 / 27 / 30 / 32 / 36 / 42 / 44 / 56 / 60 / 64）
  - 集中分布：`styles/agent-view.css`（57 条字号 / 108 条间距）、`components/marketing/KnowledgeConsole.vue`（48 / 97）、`components/app-shell/app-shell.css`（32 / 56）
- **影响**：视觉一致性依赖人工抄写；改版时需要全仓搜索替换；与「令牌单一来源」的约定不一致。`utility.css:4-9` 也承认这些值此前被复制到 6~15 个组件。
- **建议**：在 `tokens.css` 增加最小可用阶梯（如 `--space-1..8`、`--text-xs..2xl`），先迁移 `styles/*.css` 与 `utility.css` 这类共享层，再按页面逐步替换；若产品决定不引入 spacing 令牌，应在 `tokens.css` 顶部显式写明「间距不纳入令牌」的边界，避免审查口径反复。

### M-7 圆角字面量超出令牌阶梯

- **位置**（示例）
  - `frontend/src/components/app-shell/app-shell.css:54`、`:226`（`9px`）、`:170`、`:304`、`:345`（`10px`）、`:331`（`4px`）
  - `frontend/src/styles/agent-view.css:97`、`:146`、`:590`、`:666`（`6px`）、`:446`、`:693`、`:789`、`:864`（`4px`）
  - `frontend/src/styles/utility.css:124`：`.btn { border-radius: 10px }`
- **量化**：`tokens.css:18-23` 定义的阶梯是 8 / 12 / 14 / 16 / 20 / 24px，但令牌文件之外仍有 **71 处** `border-radius: <n>px`，其中 4 / 6 / 9 / 10px 均不在阶梯内。
- **说明**：`tokens.css:17` 明确允许「卡片内小件（chip / tile）刻意取更紧的值，不参与阶梯」，因此 4/6px 用于 chip 时可辩护；但 9/10px 落在**控件**上（`app-shell.css:54` 头像、`:170` 导航项、`:226` 升级按钮、`:304` 工作区切换器、`:345` 图标按钮；`utility.css:124` `.btn`），并不是 chip/tile，且没有任何语义令牌可审计「哪些是例外」。`--radius-full` 已经示范了「例外也令牌化」的做法。
- **建议**：为控件补 `--radius-control: 0.625rem`（10px）与 `--radius-xs: 0.375rem`（6px）并注释用途；页面只允许引用令牌，4px 等极端小件若保留则同样落一个语义名，避免 71 处裸值无法区分「设计例外」与「随手写」。

### M-8 Element Plus 与自定义原子组件两套并存

- **位置 / 证据**
  - `.badge`：`utility.css:34-40` 已有基类，但页面内仍有 **46 处** `.badge` 规则，且值互相冲突：
    - `views/TeamView.vue:829`：`padding: 2px 8px`
    - `views/settings.css:54`：`padding: 2px 8px`
    - `utility.css:37`：`padding: 1px 8px`
    - `views/DeveloperView.vue:642-647` 使用 `--positive` / `--destructive`，`utility.css:51-75` 使用 `--success` / `--destructive`，同名变体颜色不一致
  - `.empty`：**18 处**本地定义、33 处使用；全仓 **0 处** `el-empty`
  - `.sk`：29 处使用；`el-skeleton` 仅 `views/BillingView.vue:78`、`views/UsageView.vue:70`
  - `.btn`：约 40 处使用 vs `el-button` 约 153 处；全仓 **0 处** `el-form` / `el-form-item`
  - 删除确认：7 处原生 `window.confirm`（`KbListView.vue:68`、`TeamView.vue:251`、`AdminView.vue:86`、`AgentView.vue:320`、`KbDetailView.vue:107`、`ApiKeysView.vue:64`、`KbSettingsDialog.vue:35`）
- **影响**：同一语义（徽章/空态/骨架/按钮）存在两种实现，视觉与可访问性行为不一致；EP 的主题适配（`element-adapter.css`）覆盖不到自定义控件；`window.confirm` 无主题、阻塞主线程、移动端体验差。
- **建议**：明确「EP 负责表单/对话框/反馈，自定义类只保留卡片与营销视觉」的边界；`.badge` 统一收口到 `utility.css`（或改用 `el-tag`），空态用 `el-empty`，骨架用 `el-skeleton`，确认框统一 `ElMessageBox.confirm`。至少先消除同名变体的颜色冲突。

### M-9 Vite 构建警告：主 chunk 与 CSS 体积超阈值

- **位置**：`frontend/vite.config.ts:104-106`（仅设置 `outDir`，无 `manualChunks`）；`frontend/src/main.ts:16-17` 全量引入 `element-plus/theme-chalk/index.css` 与 dark 变量
- **构建输出**
  - `dist/assets/index-enxTphK5.js` **532.31 kB**（gzip 191.25 kB）→ 触发 `(!) Some chunks are larger than 500 kB`
  - `dist/assets/CollabMarkdownEditor-*.js` 496.45 kB（gzip 173.31 kB）
  - `dist/assets/index-B4s81cnq.css` **408.64 kB**（gzip 55.36 kB）
- **影响**：首屏（含 `home.html` 预渲染页）需要加载全部 EP 样式与运行时；主 chunk 超过 Vite 默认告警线，后续依赖增长会继续恶化；缓存粒度只有单文件，发版后所有 vendor 一起失效。
- **建议**：短期加 `build.rollupOptions.output.manualChunks`（`vue` / `vue-router` / `pinia`、`element-plus`、`markdown` 分包）；中期评估 `ElementPlusResolver({ importStyle: "css" })` 的按需样式，配合显式 dark 变量顺序解决当前全量引入的理由；将 EP locale（`App.vue:7-8` 同时静态引入 zh-cn/en）改为按语言动态加载；CI 中可设 `chunkSizeWarningLimit` 或体积预算，避免告警长期被忽略。

### M-10 流式回答每 token 全量重解析 markdown（O(n²)）

- **位置**：`frontend/src/components/chat/MessageBubble.vue:41`（`computed(() => renderChatMarkdown(props.msg.content))`）；`frontend/src/lib/markdown.ts:10-24`（无缓存/增量）；`frontend/src/views/ChatView.vue:450-455`（每个 token 替换消息对象）
- **问题**：流式期间每收到一个 token，就对「当前完整回答」重新跑一次 `markdown-it` + 引用 chip 正则替换；回答越长，单次成本越高，整体近似 O(n²)，长回答会明显卡顿。
- **建议**：流式阶段先渲染纯文本（或按 100~200ms 节流 markdown），`done` 后再做最终 markdown；或对已完成消息按 `(content, citations)` 做 memo，避免无谓重算。

### M-11 KB 详情 SSE 已连接时仍每 3 秒轮询

- **位置**：`frontend/src/views/KbDetailView.vue:64-82`（`schedulePoll` 固定 3s `fetchKbDetail`）、`:89-98`（SSE 已连接但未暂停轮询）
- **问题**：SSE 已经推送 `doc_status` / `docs` / `settings`，轮询仍并行执行完整详情请求。处理中的文档越多，重复请求越多；与后端 `refreshDocsWithBackoff` 的回源退避设计相抵。
- **建议**：把轮询严格作为兜底：`kbLive === true` 时暂停定时器，`onError` 时再启动；进度帧只用 `applyKbEvent` 就地更新，终态帧再触发一次 `refresh()`。

### M-12 API 客户端类型被弱化，且视图绕过类型化客户端

- **位置**
  - `frontend/src/api/client.ts:38-64`：`request<T>` 直接 `res.json()` 后 `as T`，无运行时校验
  - 索引签名共 9 处：`api/kb.ts:30`、`:57`；`api/chat.ts:26`、`:44`；`api/team.ts:12`、`:29`、`:33`；`api/auth.ts:18`；`api/apikeys.ts:24`
  - 视图内直接调用：`views/DashboardView.vue:34-38`（5 个端点均有 `api/` 封装却未使用）、`views/SettingsView.vue:97`、`:127`、`views/HomeView.vue:26`、`views/settings/SecurityTab.vue:113`
- **问题**：`[key: string]: unknown` 让拼错字段/后端删字段都不会编译失败，H-1/H-2/H-3/M-3 正是这类漂移的产物；Dashboard 又自建了一套 `KbItem` / `Conversation` / `AgentTask` 局部类型，与共享类型持续背离。
- **建议**：以共享契约（`@kai/shared/contracts/*`、`@kai/shared/billing/types`、`@kai/shared/admin/types`）为唯一响应类型，删除本地重复声明与索引签名；对工作区/用量/计费/安全这类高价值响应，用共享 zod schema 做一次 `parse`（失败即报错，避免静默 undefined）；视图统一走 `api/` 函数，不直接拼 `/api/...`。

### M-13 弹窗固定 px 宽度，缺少移动端适配

- **位置**：18 处 `<el-dialog width="...px">`，例如 `components/GlobalSearch.vue:176`（560px）、`views/ApiKeysView.vue:225`（480px）、`components/ModelSettings.vue:197`（480px）、`views/TeamView.vue:614`（460px）、`components/kb/ShareLinkDialog.vue:87`（440px）；`components/AppShell.vue:441` 通知浮层 `:width="360"`
- **问题**：EP 的 `--el-dialog-width` 是固定宽度，全仓没有 `max-width` 或移动端覆盖；在 360/375px 视口下 420~560px 弹窗会横向溢出，影响 PWA 移动端可用性。
- **建议**：统一改为 `:width="'min(480px, 92vw)'"`，或在 `element-adapter.css` 增加 `.el-dialog { max-width: calc(100vw - 32px) }`；`el-popover` 同理设置 `max-width`。

---

## 四、低严重问题

### L-1 登录页全局事件监听未清理

- **位置**：`frontend/src/views/auth/LoginView.vue:45-46`
- **问题**：`onMounted` 注册 `online` / `offline`，但没有 `onBeforeUnmount` 移除；SPA 内反复进入登录页会累积监听器。
- **建议**：在 `onUnmounted` 中 `removeEventListener`，与 `VerifyEmailView.vue:50-52` 的定时器清理保持一致。

### L-2 全局搜索的 loading 竞态与防抖未清理

- **位置**：`frontend/src/components/GlobalSearch.vue:69-91`
- **问题**：`finally { loading.value = false }` 对已 abort 的旧请求同样执行，可能在新请求进行中提前熄灭 loading；`debounceTimer` 在组件卸载时未清理。
- **建议**：只在 `abortCtrl.signal.aborted === false` 时更新结果/loading；`onBeforeUnmount` 清理定时器与在途请求。

### L-3 营销页健康检查在后台标签页仍轮询

- **位置**：`frontend/src/components/marketing/LiveStatus.vue:28-31`
- **问题**：固定 30s 轮询 `/api/health/ready`，未判断 `document.visibilityState`；相比 `MonitoringView.vue:34-40` 的可见性判断，多消耗公共健康检查请求。
- **建议**：复用 MonitoringView 的可见性守卫，或在 `visibilitychange` 时暂停/恢复。

### L-4 Agent 任务列表字段与共享类型不一致

- **位置**：后端 `src/app/api/agent/tasks/route.ts:26-32` 把 `versions` / `comments` 置为 `undefined`，并新增 `versionCount` / `commentCount`；共享类型 `packages/shared/src/agent/types.ts:47-82` 未声明这两个计数字段；前端 `views/AgentView.vue:605` 仍用 `task.comments?.length`
- **问题**：列表接口为减小体积把 `versions` / `comments` 置空，并新增 `versionCount` / `commentCount`，但共享 `AgentTask` 类型未声明这两个字段，前端也未消费（`AgentView.vue:605` 仍用详情里的 `task.comments?.length`）。结果列表 payload 的计数字段成为死字段，任何消费方都拿不到类型提示。
- **建议**：在共享 `AgentTask` 增加可选 `versionCount` / `commentCount`，让列表直接展示计数、减少详情请求；若确定不需要，则后端删除这两个字段，保持契约最小。

### L-5 限流面板类型缺少后端实际档位

- **位置**：`frontend/src/api/admin.ts:20-25` 只声明 `base/anon/key/kb`；后端 `src/lib/rate-limit.ts:56-66` 还返回 `integration/agent/authEmail`
- **问题**：新增档位无法被类型感知，运营看板也无法展示。
- **建议**：补齐 `limits` 字段，或直接复用后端导出的 `ReturnType<typeof getRateLimitLimits>` 形状。

### L-6 Markdown 样式在聊天与分享页重复

- **位置**：`frontend/src/components/chat/MessageBubble.vue:253-320` 与 `frontend/src/views/share/SharedReportView.vue:424-460`
- **问题**：`h1~h3 / p / pre / code / table / blockquote` 的排版规则两套维护，容易出现字号/间距漂移。
- **建议**：抽出 `styles/markdown.css`（如 `.kai-markdown`）供两处引用，组件只保留容器差异。

### L-7 分享弹窗存在两套实现

- **位置**：`frontend/src/components/kb/ShareLinkDialog.vue` 与 `frontend/src/components/agent/AgentShareDialog.vue:7-17`（9 个 props 透传）
- **问题**：Agent 分享弹窗重复实现 URL 行、复制按钮、有效期/访问次数表单；AgentView 为它维护 9 个 `share*` 状态并逐个透传，组件边界偏薄。
- **建议**：将「链接展示 + 复制」抽为共享子组件；Agent 侧改为在组件内部管理表单状态，仅保留 `open` / `share` / `saving` / `error` 等关键 props。

### L-8 超大 SFC 集中了视图与样式

- **位置**：`views/AdminView.vue` 1258 行、`components/marketing/KnowledgeConsole.vue` 1658 行、`views/HomeView.vue` 1077 行、`views/TeamView.vue` 967 行、`views/AgentView.vue` 923 行、`views/MonitoringView.vue` 864 行
- **问题**：单文件同时承载数据加载、业务规则、模板与数百行样式，review 与复用成本高；路由级 chunk 也随之变大。
- **建议**：按「数据 composable + 展示子组件 + 样式文件」拆分，优先拆 AdminView 的配置/审计/限流三个面板与 KnowledgeConsole 的场景块。

### L-9 入口层的小体积与主题细节

- **位置**：`frontend/src/App.vue:7-8` 静态引入 `zh-cn` 与 `en` 两套 EP locale；`frontend/index.html:7` `theme-color` 硬编码 `#0f172a`
- **问题**：两套 locale 都进主 chunk；`theme-color` 与 `tokens.css` 的 `--background`（亮色 40 25% 99% / 暗色 240 12% 4%）不一致，地址栏颜色在亮色下偏深。
- **建议**：locale 改为 `defineAsyncComponent` / 动态 `import()`；`theme-color` 提供 `media="(prefers-color-scheme: dark)"` 两个值并与令牌对齐。

### L-10 应用内跳转使用整页刷新

- **位置**：`frontend/src/components/AppShell.vue:288`（通知 `link` 用 `window.location.href`）
- **问题**：Vue 已接管全部路由（`router/index.ts`），通知链接仍整页加载，丢失 SPA 状态并重复拉取静态资源；注释「可能仍在 Next 侧」已与当前 V6 退役状态不符。
- **建议**：站内 `link` 改为 `router.push()`，仅外链保留 `location`。

### L-11 SSE 重连策略对 429/5xx 无退避

- **位置**：`frontend/src/lib/event-stream.ts:62-73`
- **问题**：只有 401/403/404 停止，其余失败（含 429、5xx、网关错误页）每 3s 固定重连，可能放大限流窗口内的请求量。
- **建议**：对 429 读取 `Retry-After`、对 5xx 做指数退避（上限 30s），并暴露状态给壳层提示。

### L-12 协同编辑未落盘的 120ms 内改动可能丢失

- **位置**：`frontend/src/lib/collab-session.ts:21`、`:58-88`
- **问题**：本地更新合并后 120ms 才 POST；若用户在此窗口关闭/刷新页面，没有 `beforeunload` flush 或 `sendBeacon`，最后一次输入会丢。
- **建议**：在编辑器卸载/`pagehide` 时同步 flush（`fetch(..., { keepalive: true })` 或 `sendBeacon`），同时保留现有防抖。

### L-13 二维码/密钥样式重复

- **位置**：`frontend/src/views/settings.css:197-219` 与 `frontend/src/views/auth/TwoFactorEnrollView.vue:263-281`
- **问题**：`.qr`、`.secret`、`.codes-box` 在两处各写一份，字号/圆角略有差异（`border-radius: 6px` 在 `settings.css:113/206/241` 与 `TwoFactorEnrollView.vue:274/306` 反复出现，与旁边的 `--radius-sm` 混用）。
- **建议**：抽到 `views/settings.css` 或共享组件，统一使用令牌。

---

## 五、通过项（值得保留的做法）

1. **SSE 消费正确复用共享实现**：`frontend/src/lib/event-stream.ts:12`、`views/ChatView.vue:13`、`views/AgentView.vue:24` 均 `import { consumeSseStream } from "@kai/shared/sse"`；全仓没有第二份 `getReader` / `TextDecoder` / `EventSource` 解析逻辑，符合「前端不重复实现」的约定。
2. **流式事件名与后端一致**：`ChatView.vue:448-473` 处理 `sources/token/done/error`，与 `src/lib/chat/ask.ts:9-13` 的冻结契约一致；`AgentView.vue:181-200` 处理 `step/done/error`，与 `src/lib/agent/run-handler.ts` 对齐。
3. **类型严格**：`frontend/tsconfig.json` 开启 `strict`；全仓没有 `any`（仅 CSS 文本误匹配）；`vue-tsc` 通过。
4. **路由与重组件懒加载**：`router/index.ts:12-207` 全部使用动态 `import()`；`KbContentEditor.vue:6` 对 CodeMirror/Yjs 编辑器使用 `defineAsyncComponent`。
5. **主题/高对比度基础扎实**：`tokens.css` 的令牌注释、`element-adapter.css` 对 EP 暗色变量的覆盖、`base.css` 的焦点环与 `prefers-reduced-motion` 处理都较完整。
6. **质量门禁可用**：lint、typecheck、51 个单测全部通过；构建仅剩 chunk 体积告警。

---

## 六、建议整改顺序

| 顺序 | 内容 | 关联问题 |
| --- | --- | --- |
| 1 | 修正 3 个功能级 API 脱节：品牌色生效、Dashboard 趋势、计费套餐 | H-1、H-2、H-3 |
| 2 | 补齐流式终态与并发保护：Chat `settled`、KB 设置 `baseVersion` | M-1、M-2 |
| 3 | 修复安全/分享的契约漂移：`twoFactorRequired`、429 错误分支 | M-3、M-4 |
| 4 | 统一 API 类型来源：共享契约 + zod 校验，删除索引签名与视图直连 | M-12 |
| 5 | 令牌治理：颜色 → 圆角 → 间距/字号，先共享层后页面 | M-5、M-6、M-7 |
| 6 | 组件治理：badge/empty/skeleton/confirm 统一到 EP 或单一实现 | M-8 |
| 7 | 性能：分包 + 流式 markdown 节流 + KB 轮询兜底化 + 弹窗响应式 | M-9、M-10、M-11、M-13 |

---

## 附录：验证命令与关键输出

```bash
# 依赖（只读审查需要构建/类型检查）
pnpm install --frozen-lockfile

# 类型 / 规范 / 单测
pnpm -C frontend typecheck   # 通过
pnpm -C frontend lint        # 通过
pnpm -C frontend test        # 14 files / 51 tests passed

# 构建（唯一的告警）
pnpm -C frontend build
# dist/assets/index-enxTphK5.js     532.31 kB │ gzip: 191.25 kB
# dist/assets/CollabMarkdownEditor-… 496.45 kB │ gzip: 173.31 kB
# dist/assets/index-B4s81cnq.css    408.64 kB │ gzip:  55.36 kB
# (!) Some chunks are larger than 500 kB after minification.
```

> 说明：审查期间仅安装了依赖并执行构建（`node_modules` / `dist` 均为忽略产物），**`git status` 保持干净，未改动任何受版本控制的文件**。
