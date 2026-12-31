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
   - `createTask` 在内存 `__KAI_AGENT_STORE__` 建 `status: "queued"` 任务并 fire-and-forget `persistTask`（`src/lib/db/persist/agent.ts`）。`task.agents` 取请求传入值或默认 `["planner","searcher","analyzer","writer"]`；`task.maxSteps` 取 `body.maxSteps ?? 5`（传入 `runGraph` 约束节点访问预算，见第 5.3 节）；`outputFormat` 取 `report | ppt | mindmap`（`ppt`/`mindmap` 影响的是报告正文的 Markdown 排版风格，最终导出格式由导出接口单独指定）。
2. **先订阅后入队**：通过 `subscribeAgentEvents(task.id, cb)` 订阅任务事件总线后再 `enqueue("agent-run", { taskId, userId, traceId, locale })`，避免 worker 先发布事件导致丢首帧；随后立即下发 `init`（带 `taskId`）。只有入队成功才 `recordAgentTask` 计量。队列背压 `QueueBackpressureError` 返回 `error(code="queue_busy")`，其他入队异常返回 `queue_failed` 并把任务标记 `failed`。
3. **事件传输（跨进程）**：
   - MemoryQueue（默认，无 `REDIS_URL`）：进程内总线（`src/lib/queue/` 内 `agent-bus` 机制），`worker` 进程内直接回调。
   - BullMQ（配置 `REDIS_URL`）：独立 worker 进程通过 Redis Pub/Sub 发布事件（`src/lib/queue/agent-bus-redis.ts`），web 进程订阅 Redis 频道后转发到 SSE。每个事件回调里 `handlers.ts` 都会执行 `saveTask(task)`（更新内存并异步 `persistTask` 写穿 DB，注意写穿是 fire-and-forget）再 `publishAgentEvent`。
4. **任务执行 `runTask`**（`src/lib/agent/orchestrator.ts`）：在 worker 侧注册取消控制器、执行图（报告正文在 `writer` 节点内生成）、批量回放步骤、保存 v1 版本快照、写站内通知并 `emit({ type: "done", task })`。若 `task.status === "done"`，队列 handler 额外触发 `agent.completed` Webhook（HMAC 签名 + 队列重试）；handler 的 `finally` 无条件 `publishAgentEnd(taskId)` 发出 `end`，保证成功或失败（含超时/取消/重试耗尽）SSE 都能关闭。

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

- **节点与上下文**：`fn(state, emit, ctx)` 返回部分 state 更新并浅合并（`state = { ...state, ...update }`）；`ctx` 类型为 `NodeContext { signal?: AbortSignal }`，向节点内 LLM/检索传递本次尝试的中止信号。节点可通过 `addNode(id, name, fn, options?)` 声明 `NodeExecutionOptions`（`timeoutMs` / `maxRetries` / `retryDelayMs` / `auxiliary`）。`enabledNodes`（来自 `task.agents`）之外的节点默认跳过（发 `node_skip`、记入 `completed` 并通知后继，不追加步骤）；但标记 `auxiliary: true` 的内部辅助节点（如 `expand_search`）不受角色开关过滤，避免分支已选中却被角色白名单卡死。
- **边与条件分支**：区分**无条件边**（`!edge.cond`）与**条件边**（`e.cond`）。`notifySuccessors` 先遍历条件边，取第一个返回非 `null` 的结果作为 `targets` 并发 `branch` 事件，然后追加无条件边目标；若 `targets` 为空直接 return（后继不再触发）。**因此条件边 `cond` 必须返回真实的目标节点 id，不能靠 `return null` 表达“走 else”**——本流程的 else 通过显式返回 `"analyzer"` 实现（见 4.1）。
- **并行与汇合**：多个 ready 目标用 `Promise.all` 并发执行；无条件入边计入 `indegree`，多前驱节点做 barrier 等待（`completedPred >= indegree` 或 `allSourcesCompleted` 判定未选择的分支永不会到达）。`visited` 集合保证同一节点在一次执行中只跑一次（防环 + 去重）。
- **步数上限（`maxSteps`）**：默认 `options?.maxSteps ?? 50`，判断条件为 `if (steps++ > maxSteps) throw new Error(...)`（在 `enabledNodes` 跳过判断之后自增，因此被角色开关跳过、发出 `node_skip` 的节点不占用 `steps` 预算）。因此 **`maxSteps` 语义是允许最多 `maxSteps + 1` 个非跳过节点进入执行**（详见 5.3）。
- **超时、有限重试与中止（`runGraph` 层统一兜底）**：
  - 单次尝试超时：每次尝试新建 `attemptController`，超时定时器触发时构造 `Error('StateGraph: node "<id>" timed out after <ms>ms')` 并 `attemptController.abort(err)`，同时用 `Promise.race` 拒绝超时的 Promise（即使节点函数内部忽略了 signal 也能超时退出）。`finally` 一定 `clearTimeout` 并移除外层监听，不残留悬挂定时器。
  - 超时预算来源优先级：`runGraph` 的 `nodeOptions[nodeId]` > 节点自身 `node.options` > `runGraph` 全局参数（`nodeTimeoutMs` / `maxRetries` / `retryDelayMs`）> 环境变量 `AGENT_NODE_TIMEOUT_MS`（默认 120000ms）/ `AGENT_NODE_MAX_RETRIES`（默认 1）/ 默认 `retryDelayMs` 200ms。负值/小数 `maxRetries` 会归一为非负整数。
  - 重试与退避：`maxRetries` 表示**首次尝试之外**额外重试的次数（默认 1 次重试 = 最多 2 次尝试）。仅在外层 `signal` 未中止时重试；重试间隔退避用 `sleepWithSignal`（可被 signal 立即打断并清理定时器）。
  - 外层中止：每次尝试前、`Promise.race` 后、条件边/后继通知中均检查外层 `signal`；一旦中止立即抛出（`signal.reason` 为 `Error` 时原样抛出，否则包装为 `new Error("StateGraph: run aborted")`），**绝不因 signal 中止而重试**。节点 `fn` 收到的是 `attemptController.signal`（外层 abort 或超时都会联动 abort 它）。
- **共享可变对象约定**：`state` 顶层浅拷贝合并；`workflow.ts` 各节点对 `steps` 一律使用不可变拷贝 `[...state.steps, step]` 返回，避免重试时向共享数组重复 push 同一节点步骤。`sectionChunks` / `citeKey` 为 Map 引用。

## 3. 四个节点的真实行为（`src/lib/agent/workflow.ts`）

`buildGraph(templateId, t, paceMs, options?: { locale?, branchCondition? })` 构建四个角色节点（外加条件分支时的内部 `expand_search` 节点）：

1. **`planner`**：不做 LLM 规划——直接把模板写死的 `tpl.sections.map(s => s.title)` 作为 `outline` 返回，生成 `planner` 步骤详情（含大纲列表）。若 `paceMs` > 0（`AGENT_PROGRESS_PACE_MS` 或 `opts.progressPaceMs`，默认 0 = 不等）则用 `animateProgress` 分 10 tick 线性推进进度（每 tick 检查 `ctx.signal`）。输出经 `PlannerOutputSchema` 校验。
2. **`searcher`**：
   - 调 `gatherSources(state, SECTIONS, tpl.parallelSearch, emit, { signal: ctx?.signal })` 为每个大纲章节检索内部 KB 与可选外部来源（详见 4.2 权限过滤与并发）。
   - `buildCitations` 汇总去重引用：内部每章节取前 3 条 chunk、外部每章节取前 2 条（外加全局外部前 3 条），按 `citeKey`（`docId:chunkIndex` 或外部 `r.id`）去重并分配全局编号 `n`；引用标签区分 `kb` / `web` / `arxiv` / `github`。
   - 返回经 `SearcherOutputSchema` 校验的 `sectionChunks`、`citeKey`、`citations`、`parallelExecuted` 与 `steps`（含 searcher 步骤）。
3. **`analyzer`**：仍**不调用 LLM**——用本地哈希嵌入 `embed(`${topic} ${s.title}`)` 对每个 chunk 拆出的句子（长度 > 8 字符）算 `cosine` 相似度，为每个章节挑选相似度最高且未被其他章节用掉的句子作为 `findings`（`{ section, text, nums }`）。没有候选句子时使用 i18n 兜底文案 `agentReport.step.findingFallback`。输出经 `AnalyzerOutputSchema` 校验并追加 `analyzer` 步骤。
4. **`writer`（图内真实报告生成节点）**：不再返回 `{}`——在 DAG 节点内调用 `writeReport(...)` 生成报告，传入 `ctx?.signal` 让超时/取消直达 LLM `generateText` 的 `abortSignal`：
   - 构造 `role: "writer"` 的 `AgentStep`（`detail` 从 `agentReport.step.writing` 更新为 `agentReport.step.written`），因此 `task.steps` 和 `step` SSE 回放现在都包含 writer（启用且执行时共 4 步）。
   - `writeReport`（`report.ts`）在 `isLLMEnabled()` 为 true 时调 `chatComplete`（`maxTokens: 1500`、`temperature: 0.4`，prompt 附加 `agentReport.llm.jsonInstruction` 要求输出 JSON `{ markdown, sections: [{ title, content, citations }] }`）。
   - **zod 结构化输出与优雅降级**（`schemas.ts`）：
     - LLM 返回形如 JSON（以 `{` 开头、含 ```` ```json ```` 或 ```` ```{ ```` 代码块）时，先剥离代码围栏并提取 `{...}` 子串 `JSON.parse`，再用内部 `LlmReportJsonSchema` 校验。合法则组装 `StructuredReportSchema`（`topic/format/sections/citations/markdown`），返回 `{ report: markdown, reportDocument, steps }` 并用 `WriterOutputSchema` 校验节点输出。
     - LLM 返回**非 JSON 的普通非空 Markdown**（兼容旧行为）：保留原文为 `report`，包装成单小节或 findings 小节组成的 `reportDocument`（通过 schema 校验），不会丢弃有效正文。
     - LLM 返回空串、损坏/不合法 JSON、或抛错耗尽重试：空串/坏 JSON **不崩溃也不返回 `{}`**，而是回退本地确定性 `composeReport`（见下）+ `findingsToSections`（无 findings 时用 `topic` 单节兜底）组装并通过 `WriterOutputSchema` 校验。注意：网络/LLM 异常在节点层先按重试策略重试，重试耗尽后整个节点失败（任务 `failed`），而非静默吞掉异常。

**节点输出契约（`src/lib/agent/schemas.ts`）**：`planner` / `searcher` / `expand_search` / `analyzer` / `writer` 的 partial state 返回值全部经对应 zod schema `.parse(...)`（`sectionChunks`/`citeKey` 用 `z.custom` 校验 `Map` 类型），防止节点拼出残缺 state 后无声传播。

**图后收尾（`orchestrator.ts`）**：
- 若 writer 正常执行，`task.report = finalState.report`；只有调用方在 `task.agents` 里显式禁用 `writer` 时，才在图外用本地 `composeReport` 兜底生成 Markdown（此时 `task.steps` 无 writer，3 步）。
- `task.steps` 在图结束后一次性按序 emit `step` 事件；`task.dagNodes` 按 `executedRoles`（实际产出步骤的角色）标 `"done"` 或 `"skipped"`（被跳过的分支/节点不会误标 done）。
- 成功：`status = "done"`、`durationMs`、`saveVersion`（v1）、`notify`、emit `done`。
- 失败或被取消（含 `maxSteps` 超限、节点超时/重试耗尽、signal abort）：`status = "failed"`、`durationMs`、emit `{ type: "error", message }`（abort 时取 abort reason 的 message，非 Error reason 回退 `"Agent run cancelled"`），**不保存 v1 版本、不发完成通知**；`finally` 清理外部 signal 监听并 `clearTaskRun(task.id, runController)`（仅当注册表里仍是本控制器才删除，避免误删新运行）。

## 4. 条件分支与并行检索的诚实现状

### 4.1 真实条件分支与 `branchCondition`（`src/lib/agent/branch.ts`）

条件分支不再是恒 `return null` 的空壳。触发条件：`tpl.conditionalExpand === true`（`competitive` / `tech-selection` 模板）或显式传入 `options.branchCondition`（`runTask` 对应 `RunTaskOptions.branchCondition`）时，`buildGraph` 注册：

- 条件边 `searcher → analyzer`，路由函数为 `conditionRouter(condition, "expand_search", "analyzer")`：条件为真返回 `"expand_search"`，为假返回 `"analyzer"`（**两个臂都有明确非 null 目标 id**）。
- 辅助节点 `expand_search`（`{ auxiliary: true }`）：以 `querySuffix: " deep-dive"` 再跑一次 `gatherSources`（透传 `ctx.signal`），把新 chunk 按章节合并进 `sectionChunks`（新 Map 拷贝）、在已有 `state.citations` 基础上调 `buildCitations` 去重追加新引用，返回 `SearchExpansionSchema` 校验的 `{ sectionChunks, citations, branchTriggered: true }`（不额外添加 `AgentStep`，保持角色步骤干净）。
- 无条件边 `expand_search → analyzer`：走 `expand_search` 臂时经此边汇合到 `analyzer`；走 else 臂时条件边直接指向 `analyzer`，且由于 `expand_search` 未被 `completed`，依赖 `runGraph` 的未选分支判定跳过等待 `expand_search`。
- 其余模板（`default` / `market`）未传 `branchCondition` 时保持普通无条件边 `searcher → analyzer`，不建 `expand_search` 节点。

**默认条件与 `branchTriggered` 真实性**：默认条件为 `{ path: "citations.length", op: "lt", value: 2 }`（检索后引用不足 2 条则深度补搜）。`task.branchTriggered` 只在条件边 emit 的 `branch` 事件 `targets` 包含 `"expand_search"` 且 `expand_search` 实际产出 `branchTriggered: true` 时为 true；else 臂恒为 false。实测 `competitive` 模板在无外部/零引用场景走 true 臂（`branchTriggered: true`、正常产出含 findings 的报告），有充足引用时走 false 臂直达 `analyzer`（`branchTriggered: false`）。

**条件 schema（沙箱安全，无 `eval` / `new Function`）**：`BranchConditionSchema` 为 zod 对象 + `superRefine`：

```ts
{ path: string /* min 1，点路径，如 "citations.length" */, op: "equals" | "notEquals" | "gt" | "lt" | "contains" | "exists", value?: string | number | boolean }
```

`op !== "exists"` 时强制要求提供 `value`。求值器 `evaluateCondition` 按 `.` 逐段读取 state（支持数组索引与 `.length`，遇到 null/原始值提前返回 `undefined`）：
- `equals` / `notEquals`：严格 `===` / `!==` 比较；
- `gt` / `lt`：要求两侧均为 `number`（`typeof value === "number"` 且当前值为 number），否则 false；
- `contains`：当前值为 string 时做子串包含（比较目标 `String(value)`），当前值为数组时用 `Array.includes(value)`，其余类型 false；
- `exists`：当前值 `!== undefined && !== null`（忽略 `value`）。

### 4.2 并发检索与 `visibleDocIds` 权限过滤

- **内部 KB 并发**：`gatherSources` 用 `listDocuments(kb.id).filter(d => canViewDoc(kb, d, state.userId ?? "", state.workspaceId ?? kb.workspaceId))` 预先算出当前任务属主的 `visibleDocIds`，传给每次 `retrieve(kbId, `${topic} ${s.title}`, topK, visibleDocIds)`（`topK` 取 `kb.settings.topK ?? 5`）。因此 RAG 层的权限下推（BM25 / memory / pgvector 在截断前过滤、rerank 前二次过滤）在 Agent 检索里同样生效，私有文档正文既不会挤占名额也不会进入 LLM rerank。`state.userId` 缺失时传 `""`（永不等于 `ownerId`），按非 owner 最小可见集安全降级。
- **并发 fan-out**：`parallelSearch === true` 时用 `Promise.all(sections.map(s => retrieve(...)))` 并发所有章节检索，前后发 `parallel_start` / `parallel_end`（`GraphEvent` 类型，`orchestrator.ts` 里收到 `parallel_start` 会把 `task.parallelExecuted = true`，但之后 `task.parallelExecuted = finalState.parallelExecuted` 用的是 `gatherSources` 返回值，二者一致）。`parallelSearch === false`（`default` 模板）逐章节串行检索。
- **外部来源**：当外部 Provider 已配置（Tavily/SerpAPI/Brave key 任一存在）或没有指定 `kbId` 时，额外调用真实 `searchExternal`（`src/lib/external/provider.ts`：Web 搜索有 key 才调，否则只查免费免 key 的 ArXiv 与 GitHub；失败返回空列表，不伪造外部结果）。并行模式对每个章节也并发 `searchExternal`（每源 3 条）并加一次全局主题搜索（每源 4 条）；**外部搜索调用本身不支持传入取消 signal（在调用前后检查 signal 中止，进行中的 HTTP 请求本身不中断），也不按 `visibleDocIds` 过滤（外部结果没有内部 docId 概念）**。内部 `retrieve` 与 `chatComplete` 的 signal 处理：图节点在检索循环/检索前后检查 signal；`chatComplete` 把 `opts.signal` 作为 `abortSignal` 传给 AI SDK v7 `generateText`，真正中止底层 LLM HTTP 请求。

## 5. SSE 事件、超时与取消边界

### 5.1 SSE 契约（冻结事件名）

HTTP 层对客户端暴露的 SSE 事件名保持冻结：`init` / `step` / `done` / `error` / `end`（未新增任何 SSE 事件类型）。`step` 事件负载是 `{ type: "step", step }`，不是内部 `GraphEvent` 的 `node_start/node_end`。

顺序与含义：

1. `init`：入队前立即发送（`{ type: "init", taskId }`）。
2. `step`：正常路径在 `runGraph` 结束后批量回放 `finalState.steps`（含实际执行的 `planner` / `searcher` / `analyzer` / `writer`，`expand_search` 不产步骤）。因此 SSE 上的步骤是执行摘要回放而非节点执行中途的实时进度推送（writer 在节点内产出报告，但其 `step` 帧同样在图后随其他步骤一起发出；对外契约未变）。
3. `done`：报告生成与 v1 保存成功后发 `{ type: "done", task }`（worker 发来的完整 `event.task` 优先，避免跨进程时 web 本地内存快照缺少 report/versions）。
4. `error`：执行失败、被取消/超时终止（无 code，`message` 为原因）、入队失败（带 `code: "queue_busy" | "queue_failed"`）或流空闲超时（带 `code: "stream_timeout"`）时发送。
5. `end`：收到总线 `end` 或超时回调时关闭流（队列 handler 的 `finally` 保证总会 `publishAgentEnd`）。

心跳与超时：`createSseResponse` 每 25s 心跳一次；流空闲硬超时 `AGENT_STREAM_TIMEOUT_SECONDS`（默认 300s，按距上次 `sse.send` 的空闲时间计）。

### 5.2 取消注册表、取消入口与跨进程边界（`src/lib/agent/cancellation.ts`）

- **进程内取消注册表**：模块级 `Map<string, AbortController>`（刻意不用 `globalThis.__KAI_*`，无需在 `store-registry.ts` 注册），三个导出函数均有非测试调用方：
  - `registerTaskRun(taskId, controller = new AbortController())`：`runTask` 启动时在执行进程（MemoryQueue 下即 web 进程本身；BullMQ 下为 worker 进程）注册控制器。
  - `cancelTaskRun(taskId): boolean`：查不到或已 aborted 返回 `false`，否则 `controller.abort(new Error("Agent run cancelled"))` 并返回 `true`。幂等，不直接改 task 状态字段。
  - `clearTaskRun(taskId, controller?)`：仅当未传 `controller` 或注册表内仍是同一实例时删除；`runTask` 的 `finally` 传入自己的控制器清理，正常完成/失败均不会泄漏注册表项。
- **触发取消的三条路径**：
  1. **显式取消 API**：`POST /api/agent/tasks/[id]/cancel`（`withRoute` + `authorize({ allowApiKey: true, apiKeyScope: "agent:run", permission: "agent.run" })`，404 任务不存在、403 `!canAccessTask`）。调用 `cancelTaskRun(id)`，返回 `{ ok: true, cancelled, task }`。
  2. **SSE 断连 / 客户端取消流**：`run-handler.ts` handler 返回的 cleanup 同时做 `unsubscribe?.()` 与 `cancelTaskRun(task.id)`。`sse-produce.ts` 在 `req.signal` abort、流 `controller` close、`ReadableStream.cancel()` 时都会执行一次 cleanup（若 handler 的异步初始化晚于 close 才 resolve，也会补跑一次返回的 cleanup 函数）。注意：cleanup 在**正常收到总线 `end` 关流时也会执行**，但此时 `runTask` 已结束并 `clearTaskRun`，`cancelTaskRun` 安全地返回 `false`。
  3. **SSE 空闲超时**：`onTimeout` 里先调 `cancelTaskRun(task.id)` 再下发 `error(code="stream_timeout")` 与 `end`。
- **取消生效链路**：`cancelTaskRun` abort 注册的 `runController` → 传入 `runGraph` 的 `signal` → `runNodeWithControls` 抛错且**不重试**、`sleepWithSignal` 立即醒来抛错 → 同时 `attemptController` 联动 abort 节点 `ctx.signal` → `chatComplete` 的 AI SDK `abortSignal` 中止 LLM 请求、`gatherSources`/节点在检查点停止。`runTask` catch 后落 `status = "failed"` 并 emit `error`。
- **状态模型选择（不新增 `"cancelled"`）**：现有 `TaskStatus` 联合类型为 `"queued" | "running" | "done" | "failed"`。为保持最小兼容（不加 Prisma 枚举/迁移、不改前端状态徽章与 i18n key 集合），取消后任务状态落为既有的终态 `"failed"`（错误帧 message 说明取消原因）。与队列 worker 重试的交互：若任务被 BullMQ 配置自动重试，`runTask` 内部已捕获异常不抛出，队列层不会因此重跑同一 job；未排队的 queued job 尚未 `registerTaskRun` 时 `cancelTaskRun` 返回 `false`（无法阻止尚未启动的排队项，文档如实说明）。
- **跨进程边界（诚实口径）**：`controllers` 是**当前 Node 进程内存**。在默认 MemoryQueue + `QUEUE_CONSUMER=web`（单进程）或 web 进程内嵌消费时，SSE 断开/超时/取消 API 都能直接中止执行中的图与 LLM 调用。但若使用 **BullMQ + 独立 worker 进程**，任务在 worker 进程执行，而 SSE 连接和取消 API 落在 web 进程——web 进程里的 `cancelTaskRun(task.id)` 找不到该控制器（返回 `false`），**无法跨进程中止 worker 上的运行**，此时退化为旧行为：仅断开/关闭 SSE 流，后台 worker 继续跑完并保存结果。`searchExternal` 进行中 HTTP 请求同样不被 signal 直接中断（仅在前后检查点响应取消）。

### 5.3 `maxSteps` 传递与语义映射

- `task.maxSteps`（请求默认 5；前端深度滑块最小值 3）现在由 `orchestrator.ts` 显式传给 `runGraph({ maxSteps })`；若非有限数（如 `NaN`/`Infinity`）回退为 50。
- **预算公式（计数排除跳过节点）**：`runGraph` 保持 `if (steps++ > maxSteps) throw` 公式，但放在 `enabledNodes` 跳过判断之后，即 **`maxSteps = N` 允许执行 `N + 1` 个非跳过节点**（第 `N + 1` 个执行节点进入时 `steps` 初值为 `N`，`N > N` 为 false 放行，第 `N + 2` 个才抛 `StateGraph: exceeded maxSteps (N), possible cycle`）。选择保留 `N+1` 公式且不统计跳过节点的原因：
  - UI 最小值 `maxSteps = 3` → 最多执行 4 个节点，恰好覆盖 4 个核心角色节点（`planner → searcher → analyzer → writer`），即使非启用角色被跳过也不会误耗预算。
  - 默认 `maxSteps = 5` → 最多执行 6 个节点，覆盖最坏路径 `planner → searcher → expand_search → analyzer → writer`（5 次执行），有余量。
  - 单角色子集场景（如 `agents: ["writer"], maxSteps: 1`）→ planner/searcher/analyzer 跳过不计预算，writer 正常执行并产出报告完成；若启用全部角色或触发 `expand_search`，在第 3 个待执行节点前抛 `exceeded maxSteps (1)`，任务以 `status = "failed"` + `error` SSE 收尾。
- `maxSteps` 只约束图的实际执行节点进入次数，**不约束 LLM 重试次数或单次外部搜索页数**（重试由第 2.2 节 `maxRetries` 独立控制）。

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

1. **确定性 DAG 流水线，非自主 ReAct Agent**：无工具调用循环、无 LLM 动态改计划（大纲来自模板固定章节）、analyzer 仍是本地哈希嵌入句子抽取而非 LLM 分析。改进在于 `writer` 已收归图内真实生成并支持超时/重试/取消/结构化校验，条件分支具备真实路由，而非改为自由多轮循环。
2. **`step` SSE 仍是图后批量回放**：`step` 事件在整张图跑完后一次性发送，不能反映执行中途进度；`task.dagNodes` 只在结束时按实际执行角色置为 done/skipped。`expand_search` 不产出独立 `AgentStep`。
3. **取消是进程内的，且无 `"cancelled"` 状态值**：
   - 独立 BullMQ worker 进程下，web 进程的取消 API / SSE 断开 / 超时无法中止 worker 上的运行（`cancelTaskRun` 在 web 进程找不到控制器而返回 `false`）。
   - 任务仍处于 `queued` 尚未被 worker 取出注册控制器时，`cancelTaskRun` 返回 `false`，不能阻止排队项稍后启动（取消 API 响应里的 `cancelled: false` 即表示未命中运行中控制器）。
   - 取消后任务终态复用 `"failed"`（无独立 `"cancelled"` 枚举），客户端需结合 error 帧 message 区分取消与真实故障。
   - `searchExternal` 外部 HTTP 请求不接收 signal，只能在中止检查点响应取消。
4. **超时/重试预算按节点粒度而非整任务总墙钟**：`AGENT_NODE_TIMEOUT_MS`（默认 120s）约束单次节点尝试，重试会重新计时；整任务级 SSE 空闲超时另由 `AGENT_STREAM_TIMEOUT_SECONDS`（默认 300s，按 SSE 发送活动计）控制。writer 的 LLM 返回非法 JSON 时节点内回退本地组装（成功但非 LLM 文案），而 LLM 请求本身连续抛错重试耗尽会使任务失败。
5. **Analyzer 用本地哈希嵌入选句**：跨语言/同义词泛化能力弱于真实语义 embedding（`embed` 为本地确定性向量，不走 `embedText` Provider），选出的句子可能缺乏上下文连贯性；外部搜索未配 API Key 时主要只有 ArXiv/GitHub 免费源。
6. **跨进程内存任务快照不同步（BullMQ 模式）**：任务详情/列表（`getTask` / `listWorkspaceTasks`）纯读 web 进程内存 `__KAI_AGENT_STORE__`，`GET /api/agent/tasks/[id]` 不做 DB 回源（`loadTaskFromDb` 只在队列 handler 里 `!task` 时调用）。BullMQ 独立 worker 跑完后 `saveTask` 只更新 worker 自己的内存并异步 `persistTask` 到 DB，web 订阅回调只把 `event.task` 转发进 `done` SSE（不回写 web 内存 store）——因此 `done` 事件里携带的 `task` 是最新的，但客户端随后若再用 web 接口拉任务详情/列表，可能读到 web 内存里旧的 `queued` 快照（直到进程重启全量水合或单行回源发生）。这与 ADR-0011 的内存读真源/单副本前提一致。
