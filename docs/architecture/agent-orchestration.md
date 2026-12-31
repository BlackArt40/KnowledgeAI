---
title: Agent 调研编排架构
description: 模板驱动的确定性 DAG 执行器、节点真实行为、并发检索与权限过滤、SSE 事件与取消边界、版本快照和报告导出的当前实现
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
  - engineering-guide.md
  - rag-engine.md
  - adr/adr-0011-single-replica-boundary.md
---

# Agent 调研编排架构

> 本页按 `src/lib/agent/`、`packages/shared/src/agent/` 与 `src/lib/queue/` 当前源码核实整理。
> **一句话定位**：主线 Agent 是**模板驱动的确定性 DAG 流水线**，不是自由 ReAct 循环，也不是多个自主智能体互相协商/多轮辩论的多智能体系统。“planner / searcher / analyzer / writer”是四个命名角色节点，共享一份内存 state。

## 1. 角色与入口：请求进程入队，worker 进程执行

一次 Agent 调研的生命周期跨越两个进程边界（即使单容器演示模式下也是进程内队列 + 事件总线）：

1. **入口 `handleAgentRun`**（`src/lib/agent/run-handler.ts`，挂载于 `POST /api/agent/run`）：
   - 校验会话/API Key 身份、`can(authUser.role, "agent.run")` 权限（viewer 不能发起调研）、独立 Agent 分级限流（`agentRateLimit`）、请求体契约 `AgentRunRequest`（zod），以及目标 `kbId` 的 `canAccessKb`（KB 同工作区可访问成员均可发起）。
   - `createTask` 在内存 `__KAI_AGENT_STORE__` 建 `status: "queued"` 任务并 fire-and-forget `persistTask`（`src/lib/db/persist/agent.ts`）。`task.agents` 取请求传入值或默认 `["planner","searcher","analyzer","writer"]`；`task.maxSteps` 取 `body.maxSteps ?? 5`（但其传递现状见第 5 节）；`outputFormat` 取 `report | ppt | mindmap`（`ppt`/`mindmap` 影响的是报告正文的 Markdown 排版风格，最终导出格式由导出接口单独指定）。
2. **先订阅后入队**：通过 `subscribeAgentEvents(task.id, cb)` 订阅任务事件总线后再 `enqueue("agent-run", { taskId, userId, traceId, locale })`，避免 worker 先发布事件导致丢首帧；随后立即下发 `init`（带 `taskId`）。只有入队成功才 `recordAgentTask` 计量。队列背压 `QueueBackpressureError` 返回 `error(code="queue_busy")`，其他入队异常返回 `queue_failed` 并把任务标记 `failed`。
3. **事件传输（跨进程）**：
   - MemoryQueue（默认，无 `REDIS_URL`）：进程内总线（`src/lib/queue/` 内 `agent-bus` 机制），`worker` 进程内直接回调。
   - BullMQ（配置 `REDIS_URL`）：独立 worker 进程通过 Redis Pub/Sub 发布事件（`src/lib/queue/agent-bus-redis.ts`），web 进程订阅 Redis 频道后转发到 SSE。每个事件回调里 `handlers.ts` 都会执行 `saveTask(task)`（更新内存并异步 `persistTask` 写穿 DB，注意写穿是 fire-and-forget）再 `publishAgentEvent`。
4. **任务执行 `runTask`**（`src/lib/agent/orchestrator.ts`）：在 worker 侧执行图、生成报告正文、保存 v1 版本快照、写站内通知并 `emit({ type: "done", task })`。若 `task.status === "done"`，队列 handler 额外触发 `agent.completed` Webhook（HMAC 签名 + 队列重试）；handler 的 `finally` 无条件 `publishAgentEnd(taskId)` 发出 `end`，保证成功或失败（含重试耗尽）SSE 都能关闭。

## 2. 模板与图执行器（`templates.ts`、`graph.ts`）

### 2.1 四个模板

模板定义在 `packages/shared/src/agent/templates.ts`（`TEMPLATES`）：

| 模板 id | 名称 | 章节数 | `parallelSearch` | `conditionalExpand` | 默认 `defaultFormat` |
| --- | --- | --- | --- | --- | --- |
| `default`（兜底，未知 id 也回退到它） | 通用调研 | 5 | `false` | `false` | `report` |
| `competitive` | 竞品分析 | 6 | `true` | `true` | `report` |
| `tech-selection` | 技术选型 | 6 | `true` | `true` | `report` |
| `market` | 市场洞察 | 6 | `true` | `false` | `report` |

每个模板固定包含 `planner → searcher → analyzer → writer` 四个角色与章节列表 `sections`。

### 2.2 自研 `runGraph` 执行语义（`src/lib/agent/graph.ts`）

仓库未引入 LangGraph，而是自研轻量 `GraphBuilder` / `runGraph`：

- **节点**：`fn(state, emit)` 返回部分 state 更新并浅合并（`state = { ...state, ...update }`）。`enabledNodes`（来自 `task.agents`）之外的节点直接跳过：发 `node_skip` 事件、记入 `completed` 并通知后继，但不执行 `fn`（因此也不往 `state.steps` 里追加步骤）。
- **边与条件分支**：区分**无条件边**（`!edge.cond`）与**条件边**（`e.cond`）。`notifySuccessors` 先遍历条件边，取第一个返回非 `null` 的结果作为 `targets` 并发 `branch` 事件，然后追加无条件边目标；若 `targets` 为空直接 return（后继不再触发）。
- **并行与汇合**：多个 ready 目标用 `Promise.all` 并发执行；无条件入边计入 `indegree`，多前驱节点做 barrier 等待（`completedPred >= indegree` 或 `allSourcesCompleted` 判定未选择的分支永不会到达）。`visited` 集合保证同一节点在一次执行中只跑一次（防环 + 去重）。
- **步数上限**：`maxSteps` 默认 `options?.maxSteps ?? 50`，判断条件为 `if (steps++ > maxSteps) throw`（在节点执行前计数）。
- **共享可变对象注意**：`state` 顶层浅拷贝合并，但 `sectionChunks`（Map）、`citeKey`（Map）、`steps`（数组）是引用共享的可变对象；节点同时推进进度字段时直接修改 step 对象。

## 3. 四个节点的真实行为（`src/lib/agent/workflow.ts`）

`buildGraph(templateId, t, paceMs)` 构建的四个节点都是**确定性本地逻辑**，不调用多轮工具协商：

1. **`planner`**：不做 LLM 规划！直接把模板写死的 `tpl.sections.map(s => s.title)` 作为 `outline` 返回，生成 `planner` 步骤详情（含大纲列表）。若演示节奏参数 `paceMs` > 0（`progressPaceMs` 或环境变量 `AGENT_PROGRESS_PACE_MS`，默认 0 = 不等）则用 `animateProgress` 分 10 tick 线性把进度推到 100（纯演示动画，不阻塞在真实计算完成度上——节点本地逻辑本来就同步瞬间完成）。
2. **`searcher`**：
   - 调 `gatherSources(state, SECTIONS, tpl.parallelSearch, emit)` 为每个大纲章节检索内部 KB 与可选外部来源（详见第 4 节权限过滤与并发）。
   - `buildCitations` 汇总去重引用：内部每章节取前 3 条 chunk、外部每章节取前 2 条（外加全局外部前 3 条），按 `citeKey`（`docId:chunkIndex` 或外部 `r.id`）去重并分配全局编号 `n`；引用标签区分 `kb` / `web`（🌐 URL）/ `arxiv`（📄）/ `github`（🐙）。
   - 返回 `sectionChunks`、`citeKey`、`citations`、`parallelExecuted`。
3. **`analyzer`**：同样**不调用 LLM**——用本地哈希嵌入 `embed(`${topic} ${s.title}`)` 对每个 chunk 按标点/换行拆出的句子（长度 > 8 字符）算 `cosine` 相似度，为每个章节挑选相似度最高且未被其他章节用掉的句子作为 `findings`（`{ section, text, nums }`，`nums` 取该 chunk 对应的引用编号 `[n]`）。没有候选句子时使用 i18n 兜底文案 `agentReport.step.findingFallback`。若某章节无 `sectionChunks`（如 searcher 被禁用）也会落入兜底文案。
4. **`writer`**：**空函数**（`async () => ({})`），源码注释明确写着 `Writer logic is handled after graph execution (report composition)`。函数体里没有 `state.steps.push` 逻辑、直接返回 `{}`，因此 **`writer` 步骤也不会出现在 `finalState.steps` 或 SSE `step` 事件中**。

**报告正文在图外生成（`orchestrator.ts` + `report.ts`）**：`runGraph` 返回后，先依次 emit 所有 `finalState.steps` 里的步骤，再根据 `isLLMEnabled()` 生成报告：

- LLM 可用：`generateLlmReport(task, { outline, citations, findings }, t)` 把 findings 和带 snippet 的 citations 拼进 prompt（`maxTokens: 1500`）调一次 `chatComplete`；若返回空字符串则回退本地 `composeReport`。**注意**：一次 `runTask` 最终只产出一个完整报告字符串，不是流式 token 输出。
- LLM 不可用或返回空：本地 `composeReport` 按 `outputFormat` 拼确定性 Markdown——`report`（标题 + 元信息 + 各 finding 小节带 `[n]` + 参考文献列表）、`ppt`（按 `## 第 N 页 · 标题` 分节的 Markdown 大纲）、`mindmap`（多级缩进列表大纲）。
- 收尾：`task.outline`、`task.citations`、`task.parallelExecuted` 更新，`task.dagNodes` 按 `n.enabled` 全部标成 `"done"` 或 `"skipped"`（并非逐节点实时更新 DAG 节点状态给前端），`task.status = "done"`，调用 `saveVersion(task.id, ...)` 保存首版快照，`notify` 给 `task.userId` 发 `agentDone` 通知，最后 emit `done`。任何异常被 `runTask` 的 catch 捕获：置 `status = "failed"` 并 emit `error`（不向外抛出，因此队列 handler 看到的 `runTask` 是正常返回，`finally` 仍会发 `end`；只有 handler 内 `runTask` 之外的代码抛错才走队列层 catch 再补发 `error`）。

## 4. 条件分支与并行检索的诚实现状

### 4.1 条件分支 `return null` 的实际后果（重点边界）

`workflow.ts` 中 `tpl.conditionalExpand` 为 true 时（即 `competitive` 和 `tech-selection` 两个模板），注册的是：

- `builder.addEdge("searcher", "analyzer", (s) => { ... return null; })`——**条件分支两个分支都 `return null`**（注释写着“here we just record it / proceed to analyzer anyway”，代码本意是“不展开、继续进 analyzer”）。

但在 `graph.ts` 的 `notifySuccessors` 语义里，**条件边返回 `null` 的含义是“不触发这条边”**，不是“跳到 `edge.to`”；同时这条边因为带了 `cond` 也不会进入无条件边列表兜底。结果是：

- `competitive` 和 `tech-selection` 模板下，`searcher` 跑完后条件边返回 `null`、`targets` 为空，`notifySuccessors` 提前 return——**`analyzer` 和 `writer` 节点都不会被执行**，`branch` 事件也不会发出（所以 `task.branchTriggered` 不会被置为 true，`finalState.branchTriggered` 初值是 `false` 也没有节点写它）。
- `finalState.findings` 保持空数组 `[]`；图外 `orchestrator.ts` 仍继续生成报告：LLM 开启时 `generateLlmReport` 拿到空 `findings` 但有 searcher 产出的 `citations`（含 snippet）仍可能写出引用驱动的文本；LLM 关闭走 `composeReport` 时 `report` 正文没有各小节段落，只剩标题/元信息与参考文献列表。
- `default`（`conditionalExpand: false`）与 `market`（`conditionalExpand: false`）模板走普通无条件边 `searcher → analyzer`，能正常跑完 searcher 与 analyzer 并产出 `findings`（writer 节点本身仍为空操作）。

这是当前代码已核实的真实缺口（本页如实记录，不以注释中的“proceed to analyzer anyway”冒充已实现）。修复方向（后续迭代）应是把条件函数改为非 null 分支返回 `"analyzer"` 或显式目标 id，或改为节点内条件标志 + 无条件边；同时补齐两个模板端到端单测断言 `analyzer` 节点被执行。

### 4.2 并发检索与 `visibleDocIds` 权限过滤

- **内部 KB 并发**：`gatherSources` 用 `listDocuments(kb.id).filter(d => canViewDoc(kb, d, state.userId ?? "", state.workspaceId ?? kb.workspaceId))` 预先算出当前任务属主的 `visibleDocIds`，传给每次 `retrieve(kbId, `${topic} ${s.title}`, topK, visibleDocIds)`（`topK` 取 `kb.settings.topK ?? 5`）。因此 RAG 层的权限下推（BM25 / memory / pgvector 在截断前过滤、rerank 前二次过滤）在 Agent 检索里同样生效，私有文档正文既不会挤占名额也不会进入 LLM rerank。`state.userId` 缺失时传 `""`（永不等于 `ownerId`），按非 owner 最小可见集安全降级。
- **并发 fan-out**：`parallelSearch === true` 时用 `Promise.all(sections.map(s => retrieve(...)))` 并发所有章节检索，前后发 `parallel_start` / `parallel_end`（`GraphEvent` 类型，`orchestrator.ts` 里收到 `parallel_start` 会把 `task.parallelExecuted = true`，但之后 `task.parallelExecuted = finalState.parallelExecuted` 用的是 `gatherSources` 返回值，二者一致）。`parallelSearch === false`（`default` 模板）逐章节串行检索。
- **外部来源**：当外部 Provider 已配置（Tavily/SerpAPI/Brave key 任一存在）或没有指定 `kbId` 时，额外调用真实 `searchExternal`（`src/lib/external/provider.ts`：Web 搜索有 key 才调，否则只查免费免 key 的 ArXiv 与 GitHub；失败返回空列表，不伪造外部结果）。并行模式对每个章节也并发 `searchExternal`（每源 3 条）并加一次全局主题搜索（每源 4 条）；**外部搜索调用本身没有传入取消 signal，也不按 `visibleDocIds` 过滤（外部结果没有内部 docId 概念）**。

## 5. SSE 事件、超时与取消边界

### 5.1 SSE 契约（冻结事件名）

HTTP 层对客户端暴露的 SSE 事件名为 `init` / `step` / `done` / `error` / `end`（注意：`step` 事件负载是 `{ type: "step", step }`，**不是** worker `GraphEvent` 的 `node_start/node_end`——图执行器内部的 `node_start/node_end/node_skip/graph_end` 事件在 `orchestrator.ts` 的 `emit` 回调里没有被转发为 `step` SSE，步骤是在整个 `runGraph` 完成后才一次性按顺序 emit 出来的）。

顺序与含义：

1. `init`：入队前立即发送（`{ type: "init", taskId }`）。
2. `step`：正常路径在 `runGraph` 结束后批量发 `finalState.steps` 中每个步骤（含 planner / searcher / analyzer，取决于节点是否被 `task.agents` 启用且实际执行——见第 4.1 节条件分支缺口）。因为批量在图后发送，SSE 上的“进度”是步骤摘要回放而非节点执行中的实时进度推送（前端如需实时感只能配合步骤自带的进度动画，但服务端是一次性发出的）。
3. `done`：报告生成与 v1 保存成功后发 `{ type: "done", task }`（worker 发来的完整 `event.task` 优先，避免跨进程时 web 本地内存快照缺少 report/versions）。
4. `error`：执行失败、入队失败（带 `code: "queue_busy" | "queue_failed"`）或流超时（带 `code: "stream_timeout"`）时发送。`message` 为可读错误，不暴露内部 trace。
5. `end`：收到总线 `end` 或超时回调时关闭流（队列 handler 的 `finally` 保证总会 `publishAgentEnd`）。

心跳与超时：`createSseResponse` 每 25s 发一次心跳，服务端硬超时 `AGENT_STREAM_TIMEOUT_SECONDS`（默认 300s）。

### 5.2 取消边界（诚实口径）

- **关闭 SSE ≠ 取消后台任务**：客户端断开连接（或 `AGENT_STREAM_TIMEOUT_SECONDS` 到期）时，`sse-produce.ts` 的 close/abort cleanup 会执行 handler 返回的 `unsubscribe`（退订事件总线）并停止向该连接推送，但**不会取消队列里已入队的 `agent-run` job**。`runTask` 不接收 `AbortSignal`，内部 `retrieve` / `searchExternal` / `chatComplete` 也不传请求级取消信号；`run-handler.ts` 注释与超时处理明确写了“任务仍由 worker/队列恢复兜底”。
- **没有取消任务的 API**：`src/app/api/agent/` 下任务路由只有创建运行（`/run`）、查询/删除（`tasks/[id]` 的 DELETE 是删除任务记录，不会给正在运行的队列 job 发取消指令）以及报告/版本/评论/分享路由，无 `/cancel` 端点。
- 因此前端“停止生成/关闭弹窗”对 Agent 调研只能关闭流和停止展示，后台任务仍会跑完并保存报告；这也是与问答 SSE（`answer-pipeline.ts` 支持 `signal` 取消上游 LLM fetch）的关键差异。

### 5.3 `maxSteps` 传递现状

- 请求体 `maxSteps`（默认 5）被存入 `task.maxSteps`（`store.ts` 字段），但 **`orchestrator.ts` 调 `runGraph` 时只传了 `{ enabledNodes, emit }`，没有把 `task.maxSteps` 作为 `maxSteps` 传进去**。
- 因此 `runGraph` 实际用的是它自己的默认值 `maxSteps ?? 50`（且判断是 `steps++ > maxSteps`）；`task.maxSteps` 目前只是持久化在任务记录上的元数据，不限制图执行步数，也不控制外部搜索页数或检索轮数。由于模板图是固定 4 个节点且无回环，`steps` 实际最多到 4，不会触达默认 50。

### 5.4 崩溃恢复

- BullMQ 模式（`REDIS_URL` 配置时）：由 BullMQ 自身的 stalled job 机制接管队列状态。
- MemoryQueue 模式：队列状态在内存，进程重启即丢。`src/lib/queue/recovery.ts` 的 `recoverInterruptedJobs()` 在 DB 启用且非外部队列时，启动扫描 DB 中 `status IN ("queued", "running")` 的 `agentTask` 行重新 `enqueue("agent-run", ...)`（同样扫描 `queued/processing` 的 `kbDocument` 重投 `doc-process`），避免任务永久卡在 queued/running。重投会从头重新执行整个 `runTask`。

## 6. 报告导出、版本快照与访问控制

### 6.1 导出（`src/lib/agent/export/index.ts` 与 `export/route.ts`）

`exportReport(task, format, { locale })` 支持 4 种格式（`ExportFormat`）：

| format | 产物与文件名 | 说明 |
| --- | --- | --- |
| `md` | `text/markdown`，`<topic>.md` | 原样返回 `task.report` |
| `pptx` | OOXML `.pptx` zip 包（`export/pptx.ts` 生成），`<topic>.pptx` | 解析报告 Markdown 标题/要点分页生成 PPTX，无需外部服务 |
| `pdf` | **自包含打印 HTML**（`export/pdf-print.ts`），`<topic>.html`，`contentType: text/html` | 不是服务端二进制 PDF！浏览器打开后用“打印 → 另存为 PDF” |
| `mindmap` | OPML 2.0 XML（`export/opml.ts`），`<topic>.opml` | 思维导图大纲，可导入 Xmind 等工具 |

文件名 `safeName` 会把路径/特殊字符替换为 `_` 并截断 60 字。三种 `outputFormat`（`report` / `ppt` / `mindmap`）控制 `task.report` 的 Markdown 组织方式，`exportReport` 的 4 个 `format` 控制下载文件格式，两者相互独立（例如 `outputFormat` 为 `report` 也可以导出 `pptx`）。

### 6.2 版本快照（`src/lib/agent/store.ts`）

`versions` 存在 `AgentTask.versions` 上并随 `persistTask` 写入 DB JSON 列（`src/lib/db/persist/agent.ts`），水合时恢复（`src/lib/db/hydrate/identity.ts`）：

- `saveVersion(taskId, label?, author?)`：首次运行完成后保存初始版本（label 为 `agentReport.version.initial` 文案）；若内容与最新快照完全相同则跳过不重复存；快照条数上限 50，超出从头部淘汰。手动保存也走同一入口。
- `editReport(taskId, content, author?)`：编辑正文前若旧内容非空且与新内容不同，先把旧内容推入 `versions` 快照再覆盖 `task.report`。
- `restoreVersion(taskId, versionId, author?)`：恢复历史版本前，若当前 `task.report` 与目标不同，先调用 `saveVersion` 把当前正文快照保存一次再覆盖。
- 版本路由位于 `/api/agent/tasks/[id]/versions` 与 `versions/[vid]`。

### 6.3 任务与分享访问控制

- 内部任务读权限统一走 `canAccessTask(task, user)`（`store.ts`）：`task.workspaceId === user.workspaceId || task.userId === user.id`（同工作区成员可见任务列表/详情，`listWorkspaceTasks` 支持工作区历史任务中心）；子路由经 `src/lib/agent/route-access.ts` 复用该规则，不各自内联。
- 公开分享（`/api/agent/public/[id]` 与 `tasks/[id]/share`）通过 `shareConfig`（`enabled`、访问密码哈希 `hashPassword/verifyPassword`、浏览计数 `recordShareView`）控制免登录只读访问报告；运行 Agent（`/api/agent/run`）本身要求登录/API Key + `agent.run` 权限 + KB `canAccessKb`。

## 7. 已知局限汇总

1. **确定性四节点流水线，非自主 Agent**：无工具调用循环、无 LLM 动态改计划（大纲来自模板固定章节）、analyzer 是本地哈希嵌入句子抽取而非 LLM 分析；`writer` 是空节点，正文在图外一次性生成。
2. **`conditionalExpand` 条件分支缺口**：`competitive` 与 `tech-selection` 模板的 `searcher → analyzer` 条件边恒 `return null`，导致 `analyzer` 未执行、`findings` 为空（详见 4.1）；`branchTriggered` 不会被触发。
3. **SSE 步骤非实时**：`step` 事件在整张图跑完后一次性批量发送，不能反映执行中途进度；`task.dagNodes` 只在结束时一次性置为 done/skipped。
4. **无运行中取消**：断连或 SSE 超时不终止队列任务和底层 LLM/检索调用，也无取消 API。
5. **`maxSteps` 未传给执行器**：用户传入的 `maxSteps` 不约束 `runGraph`（恒用默认 50），也不约束重试或搜索次数。
6. **Analyzer 用本地哈希嵌入选句**：跨语言/同义词泛化能力弱于真实语义 embedding（`embed` 为本地确定性向量，不走 `embedText` Provider），选出的句子可能缺乏上下文连贯性；外部搜索未配 API Key 时主要只有 ArXiv/GitHub 免费源。
7. **跨进程内存任务快照不同步（BullMQ 模式）**：任务详情/列表（`getTask` / `listWorkspaceTasks`）纯读 web 进程内存 `__KAI_AGENT_STORE__`，`GET /api/agent/tasks/[id]` 不做 DB 回源（`loadTaskFromDb` 只在队列 handler 里 `!task` 时调用）。BullMQ 独立 worker 跑完后 `saveTask` 只更新 worker 自己的内存并异步 `persistTask` 到 DB，web 订阅回调只把 `event.task` 转发进 `done` SSE（不回写 web 内存 store）——因此 `done` 事件里携带的 `task` 是最新的，但客户端随后若再用 web 接口拉任务详情/列表，可能读到 web 内存里旧的 `queued` 快照（直到进程重启全量水合或单行回源发生）。这与 ADR-0011 的内存读真源/单副本前提一致，也是 ADR-0012 类跨进程一致性的已知边界。
