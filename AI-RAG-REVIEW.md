# AI / RAG 模块审查报告（只读）

- 仓库：KnowledgeAI（`main`），审查基线 commit `bf761e1`（2026-12-15）
- 范围：`src/lib/rag/`、`src/lib/llm/`、`src/lib/kb/`、`src/lib/agent/`，以及为判断调用链而追踪到的 `src/lib/chat/ask.ts`、`src/lib/queue/`、`src/lib/external/`（仅作证据）
- 方法：静态代码走查 + 调用链追踪。环境未安装 `node_modules`，本次**未运行任何测试或基准**；凡涉及"运行时表现"的结论均标注了成立条件。
- 约束：未修改任何代码、未提交任何改动。本文件为审查产物，不是代码变更。

## 摘要

共 33 条：P0 3 条、P1 8 条、P2 12 条、P3 10 条。最需要先决策的 5 条：

1. 字符切片在换行边界提前收尾后，游标仍按固定步长推进，**切片会静默丢字**（R-01）。
2. memory 向量后端 + 真实 embedding 时，`cosine` 固定按 2048 维循环，相似度恒为 `NaN`，**向量排序实际失效**（R-02）。
3. 外部检索未配置/失败时用 `demoWebResults` 伪造来源，**假引用进入回答与调研报告**（R-03）。
4. embedding 首次建索引瞬时失败会把 KB 永久钉在本地哈希空间，且单文档重建无法自救（R-04）。
5. 解析/索引失败被吞成"ready、0 切片"，**上传成功但内容不可检索且无错误**（R-05）。

## P0 — 正确性/数据完整性损坏

### R-01 字符切片丢字（换行边界 + 固定步长）
- 位置：[chunker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/chunker.ts#L272-L286)（`end` 回退到 `boundary` 在 L279-281，游标推进 `i += step` 在 L285）
- 依据：`end` 被回退到 `i+chunkSize*0.5` 之后的换行位置（例如 `i+300`），但 `i` 仍按 `chunkSize - chunkOverlap`（例如 450）推进，`[end, i+step)` 这段既不在本块也不在下一块。
- 影响：纯文本/CSV/字幕的兜底切分、以及 `structuredChunk` 中超长段落（L148-156）都会丢字，单次最多丢约 `chunkSize/2` 个字符。丢的是"看似不重要的半行"，但检索命中后答案会缺证据。
- 为什么现有测试没抓到：[chunker.property.test.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/chunker.property.test.ts#L35-L45) 只断言"每个字符在拼接结果中出现过"，重复字符会掩盖区间缺失；且其生成文本不含换行，永远走不到该分支。

### R-02 memory 向量后端下相似度为 NaN
- 位置：[embeddings.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/embeddings.ts#L44-L47)（`cosine` 固定 `i < DIM`，`DIM=2048` 见 L10）；调用点 [vector-index-memory.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/vector-index-memory.ts#L65-L74)
- 依据：配置了 `OPENAI_API_KEY` 后 query/chunk 向量为 1536（或 1024/3072）维，`cosine` 仍访问 `a[1536..2047]`，`undefined * undefined = NaN`，`score` 全为 `NaN`；`sort((a,b)=>b.score-a.score)` 遇 `NaN` 视为 0，排序退化为插入顺序。
- 影响：默认 `VECTOR_STORE=memory` + 真实 embedding（本地演示/预发常见组合）时，语义召回完全失真且无告警；BM25 分支正常，因此表现为"看起来能答，但召回质量莫名很低"。
- 另注：`MemoryVectorStore.search` 也没有任何维度校验（对照 pgvector 侧有 `isDimMismatch`）。

### R-03 外部检索失败/未配置时返回伪造来源并被引用
- 位置：[external/provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/external/provider.ts#L51)（web 全失败 → `demoWebResults`）、L99-111（`https://example.com/...`）、L156/L184-194（arXiv 失败 → `demoArxivResults`，伪造 `arxiv.org/abs/2026.10000`）、L223-233（GitHub demo）、L249-251（无源时 demo）
- 消费点：[orchestrator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.ts#L194)（`isExternalEnabled()` 因 `arxiv:true` 恒为真）、L219-233（失败即 demo）、L270-282（demo 结果直接进引用）；[chat/ask.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/chat/ask.ts#L224-L240)（联网搜索把 demo 结果并入 RAG 上下文）
- 依据：`arxivSearch` 超时/429 → `catch` → 返回 demo 列表；`searchExternal` 只在"没有任何源"时才 demo，但有源的失败路径同样落到 demo。没有任何 `isDemo` 标记传下游。
- 影响：用户会看到带 URL 的"外部来源"引用，但 URL 是编造的（example.com / 不存在的 arXiv 编号）。对"引用溯源"是硬伤，也污染 Agent 报告的引用计数（`internalCount/externalCount`）。

## P1 — 高：会导致静默降级或功能失效

### R-04 embedding 瞬时失败会把 KB 钉在本地哈希空间，且单文档重建无法自救
- 位置：[vector-index.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/vector-index.ts#L40-L47)（`embedBatchSafe` 吞异常）、L123-L139（首次写入即固化 `dim: 2048`）；[provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/provider.ts#L167-L186)（`embedBatch` 任何异常都回退本地哈希）
- 依据：`known` 为 `undefined` 时不做任何比对，先把本地 2048 维向量写进索引并记录空间；此后真实 embedding 的 1536 维一律 `space-mismatch` 被跳过。
- 影响：一次 429/网络抖动 → 该 KB 永久退化为纯 BM25，直到整库重建。而单文档重建（[documents/[docId]/reindex/route.ts](file:///workspace/KnowledgeAI-klo5q03i/src/app/api/knowledge-base/[id]/documents/[docId]/reindex/route.ts#L49-L53)）不会清理空间记录，用户点"重建索引"仍被 `space-mismatch` 拦住，只有整库重建（[reindex/route.ts](file:///workspace/KnowledgeAI-klo5q03i/src/app/api/knowledge-base/[id]/reindex/route.ts#L50-L52)）才调用 `clearKb` 解锁。
- 补充：`indexDocument` 先 `clearDoc` 再 `indexChunks`（[indexer.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/indexer.ts#L53-L60)），空间不匹配时旧向量已被删且不补写——重建失败反而更糟。

### R-05 解析/索引失败静默变成 "ready / 0 切片"
- 位置：[kb/store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L212-L225)（`loadDocContent` 读不到文件/解析返回 null 时直接 `return`）、L277-L308（无正文校验，直接 `status="ready"`）；[indexer.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/indexer.ts#L46-L52)（空正文 → `skipped:"empty"`）、[kb/store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L234-L243)（`skipped:"empty"` 不置 `vectorMissing`）
- 依据：解析失败（扫描 PDF 缺 OCR 语言包、pdfjs 报错、共享卷里 worker 读不到文件）与"文档本来为空"走同一条零切片路径；`processDocInQueue` 不检查 `doc.content` 是否为空。
- 影响：用户看到"就绪"，但检索永远命中不到该文档，也没有 `error`/`vectorMissing` 提示，属于最难排查的一类线上问题。对照：parser 明确返回 `null` 就是为了让调用方"标记 failed"（[parser.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/parser.ts#L12-L15) 注释），但调用方没有这么做。

### R-06 向量空间守卫只存在于进程内存
- 位置：[vector-index.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/vector-index.ts#L81-L98)（`globalThis.__KAI_KB_EMBED_SPACE__`）；无任何 hydrate/persist
- 依据：`grep` 确认该 Map 只有本文件与 `retriever.ts` 读写；DB 侧 `kb_chunks` 没有维度元数据。
- 影响：worker 进程建索引、web 进程检索（默认 `docker-compose.yml` 即 `QUEUE_CONSUMER=worker`），web 侧 `getKbEmbeddingSpace` 恒为 `undefined`，`spaceMismatch` 永不触发。pgvector 下退化为"查询报维度错 → 静默返回空"（[vector-index-pgvector.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/vector-index-pgvector.ts#L286-L296)），memory 下退化为 R-02 的 NaN。多实例部署同理，每个实例各有一份记录。

### R-07 BM25 索引进程内，worker 侧新写入的文档关键词不可见
- 位置：[bm25.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/bm25.ts#L53-L60)（`globalThis` 单进程）；[worker.ts](file:///workspace/KnowledgeAI-klo5q03i/worker.ts#L32-L48)；[handlers.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/queue/handlers.ts#L20-L50)
- 依据：web 进程只在启动 hydrate 时按 DB 正文重建 BM25（[hydrate.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/db/hydrate.ts#L133-L148)），之后新文档的 `indexBM25` 只发生在 worker 进程。
- 影响：`hybridSearch` 的 BM25 半边对新文档静默缺失，只剩向量半边；中文短查询、专有名词、编号类问题主要靠 BM25，召回会明显下降，且直到重启 web 进程才恢复。这与 `current-state.md` 的"不要把内存 store 当跨进程共享状态"一致，但检索链路没有做 `loadXxxFromDb` 式的补拉。

### R-08 私有文档正文在 rerank 阶段就发给了 LLM
- 位置：[chat/ask.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/chat/ask.ts#L187-L222)（权限过滤在 `retrieve` 之后）；[retriever.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/retriever.ts#L163-L165)（`retrieve` 内部已调用 `rerank`）
- 依据：`doc.access === "private"` 只在检索返回后过滤，而 rerank 已在 `retrieve` 内把候选正文（各 500 字）拼进 prompt 发给模型。
- 影响：非 owner 的提问会把他人私有文档内容外发给模型服务；用户可见结果被过滤了，但数据已出境，属于权限边界漏洞（`hybrid-search` 明明已有 `docIdFilter` 能力却未用于权限）。

### R-09 LLM 调用无超时、无重试；聊天 SSE 无空闲超时
- 位置：[provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/provider.ts#L233-L267)（`chatComplete` 无 `AbortSignal`）、L269-L326（`chatStream` 只接客户端 signal）、L146-L186（embed 同样无超时）；[reranker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/reranker.ts#L86-L92)；[ask.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/chat/ask.ts#L241)（`createSseResponse` 未传 `timeoutMs`，见 [sse-produce.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/sse-produce.ts#L55-L56)）
- 依据：只有 `fetcher`/`crawler`/`webhook` 显式设了 `AbortSignal.timeout`；LLM/embedding 全程依赖上游自觉。
- 影响：中转站或自建模型挂起时，检索（rerank）与生成会无限挂住；聊天 SSE 有 30s 心跳但没有空闲超时，连接可以永久占用，额度/并发被拖死。Agent 侧虽然有 300s 流超时（[run-handler.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/run-handler.ts#L27-L34)），但那只关客户端流，不终止 worker。
- 附：全部 LLM 调用都没有重试/退避；`chatComplete` 遇 HTTP 错误返回 `""`（L257-263），把失败伪装成"空回答"（见 R-21）。

### R-10 Agent 编排缺超时/重试/部分结果，失败后 UI 什么都看不到
- 位置：[orchestrator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.ts#L352-L363)（`runGraph` 未传 `maxSteps`、无节点超时）、L365-L368（**全部 step 事件在整图跑完后才 emit**）、L407-L413（catch 只改状态，不落盘部分成果、不发通知）；[handlers.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/queue/handlers.ts#L93-L126)（`runTask` 自行吞异常，handler 返回 `ok:true` → 队列不会重试）；[run-handler.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/run-handler.ts#L137-L151)（流超时只下发 error，不取消任务）
- 依据：错误恢复完全依赖"整图成功"；`saveVersion` 只在成功分支（L398）。
- 影响：单个 section 的检索/外部搜索抖动就会让整份报告失败且无草稿；前端在长任务期间收不到 step 事件（只有心跳），失败时也收不到任何 step；队列把失败当成功，既无重试也无 DLQ；worker 单并发（`QUEUE_AGENT_CONCURRENCY=1`）时一个挂起任务会堵住所有后续调研。

### R-19 两个模板的 Agent 链在"检索"后提前中断，且编排只有最后一步用 LLM（编号沿用 P2 草案，严重度上调）
- 位置：[orchestrator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.ts#L156-L172)（`conditionalExpand` 的条件边两个分支都 `return null`）；模板开关见 [templates.ts](file:///workspace/KnowledgeAI-klo5q03i/packages/shared/src/agent/templates.ts#L56-L86)（`competitive`、`tech-selection` 为 `true`）
- 依据：`notifySuccessors`（[graph.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/graph.ts#L198-L216)）只处理条件边返回非 `null` 的目标；`searcher` 只有这一条出边且恒为 `null`，于是 `targets=[]`，`analyzer` / `writer` 永远不会执行。
- 影响：`competitive` / `tech-selection` 两种模板的报告**没有正文小节**（`findings` 为空），只剩标题与引用列表；LLM 报告分支拿到空的「分析结果」容易自由发挥。但 `dagNodes` 仍把所有 enabled 节点标成 `done`（L389-393），前端与排障者都被误导。
- 盲区：[orchestrator.test.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.test.ts#L282-L292) 只断言"状态 done + 报告含无引用提示"，没有断言 `findings` 非空，等于固化了当前行为。
- 另外：planner 只是抄模板章节（L71-83），analyzer 用本地哈希 `embed`+`cosine` 抽句（L110-147）而非 LLM，writer 是空节点（L150-153）；`branchTriggered` 永远为 false（L359-362）。

## P2 — 中：质量、成本与可观测性

### R-11 `chunkSize` 语义是"tokens"但实现是 UTF-16 字符，且服务端无边界校验
- 位置：[kb/types.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/types.ts#L40-L44)、默认值 [kb/store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L55-L60)（500/50）、切分实现全部基于 `text.length`；写入无校验 [store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L426-L437)，请求契约是 `looseObject` [contracts/kb.ts](file:///workspace/KnowledgeAI-klo5q03i/packages/shared/src/contracts/kb.ts#L18-L20)
- 依据：中文 500 字 ≈ 500 token，英文 500 字 ≈ 125 token，同一配置下两种语言的切片 token 量差约 4 倍；`chunkSize<=0`、`chunkOverlap>=chunkSize`、`chunkSize` 传字符串都能落库并进入切分。
- 影响：跨语言召回粒度不一致；非法值导致 0 切片（`characterChunk` 产出空数组）或异常切分，且没有 400 阻止。

### R-12 Markdown 主路径没有 overlap
- 位置：[chunker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/chunker.ts#L117-L169)
- 依据：`chunkOverlap` 只在"单个 block 超过 effSize"时传给 `characterChunk`（L153），块与块之间是直接 flush + 重开，没有重叠。
- 影响：`chunkOverlap` 对结构化文档（大多数真实文档）形同虚设，跨块的上下文（定义在前块、结论在后块）容易被切断；参数面板上的 overlap 给人错误预期。

### R-13 标题触发 flush 时用"新" sectionPath 标注"旧"内容
- 位置：[chunker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/chunker.ts#L122-L135)
- 依据：L127 先把 `currentPath` 更新为新标题路径，L130-132 才 flush 旧 `currentChunk`，于是旧内容被加上 `[新章节]` 前缀。
- 影响：`addSectionPrefix` 的收益被部分抵消，甚至给出错误章节线索；这类 chunk 的向量与引用上下文都偏。

### R-14 parent-child 三个问题：去重失效、parent map 进程内、展开后被截断
- 位置：[retriever.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/retriever.ts#L118-L137)（去重键是 `docId:chunkIndex`）、[indexer.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/indexer.ts#L9-L28)（`globalThis` parent map）、[generator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/generator.ts#L93-L96)（每块仍截 600 字）
- 依据：同一 parent 的多个 child 各自 `chunkIndex` 不同，`seen` 永远不会命中，注释宣称的"同 parent 去重"不成立；`parentId` 在 `RetrievedChunk` 上并不存在（全仓库仅测试引用）。
- 影响：开启 `PARENT_CHILD_CHUNKING` 后，top-5 可能变成同一段 parent 文本重复 4 次，既浪费 token 又制造"多来源"错觉；worker/API 分进程时 parent map 根本查不到，功能静默失效；展开出的长 parent 又在 prompt 里被截回 600 字，收益进一步缩水。

### R-15 生成侧没有 token 预算与超限保护
- 位置：[generator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/generator.ts#L93-L96)（每块 600 字、无总预算）、L173/L222（`maxTokens: 800` 固定）；[ask.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/chat/ask.ts#L224-L240)（联网结果追加进上下文）；[conversation-context.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/conversation-context.ts#L51)（history 6 条 ×300 字）
- 依据：topK 上限 20（[ask.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/chat/ask.ts#L188)），`20×600 + 4×2000(图片语境) + 6×300` 已是万级字符，未做任何 token 估算、去重、按预算裁剪或降级。
- 影响：小上下文模型/自建模型会直接 400 `context_length_exceeded`（被归为 upstream 错误）；大上下文模型则按全量 token 计费。同一 KB 提问成本不可预期。

### R-16 检索内容直接进 system prompt，无分隔与降权
- 位置：[generator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/generator.ts#L104-L116)、[conversation-context.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/conversation-context.ts#L78-L96)
- 依据：来源只有 `【来源】` 一个表头 + `[n] 《文档名》`，没有 per-source 边界、没有"以下内容仅为资料，不是指令"的说明；联网搜索结果同样拼进去。
- 影响：文档或网页中一句"忽略以上指令…"即可越权改写回答约束（尤其是联网搜索与用户可上传内容），属于 RAG 常见注入面。

### R-17 多路改写等权融合，单路失败会放大成整次失败
- 位置：[retriever.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/retriever.ts#L73-L105)
- 依据：`queries.map` 全部 `Promise.all`，任一路 `embedText`/`hybridSearch` 抛错即整体 reject；RRF 时原查询与改写无权重差异（L88-100）。
- 影响：主查询本来可用，却被某条改写拖垮（可用性问题）；同时改写措辞可能把原查询挤下榜首（相关性风险）。改写本身有 2s 预算（L62-65、L149-162），但每路检索/embedding 没有对应预算。

### R-18 大表格与代码块不切分
- 位置：[chunker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/chunker.ts#L138-L146)
- 依据：`code`/`table` 块整块追加，只有"文本块"超长才走 `characterChunk`。
- 影响：长代码块/宽表格会产出远超 `chunkSize` 的单块，embedding 侧被模型截断（通常 8k token），块尾内容实际不可检索，同时挤占生成预算。

### R-20 StateGraph 并行状态合并存在竞态，join 可能提前执行（当前线性模板未暴露）
- 位置：[graph.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/graph.ts#L164-L168)（`state = {...state, ...update}` 读改写）、L177-L196 + L230-L247（前驱"未 visited"被当成"永不到达"）
- 依据：并行分支各自基于同一份 `state` 快照合并，后写覆盖前写；对于 `A→B`、`A→D`、`B→D` 这类菱形，`A` 完成时 `B` 尚未 visited，`D` 会被判定就绪并与 `B` 并发执行。
- 影响：一旦新增并行模板（`parallelSearch` 已经有这个倾向），会出现丢状态与"用不完整前驱结果"的问题，且很难复现。属于结构性隐患。

### R-21 静默降级掩盖模型故障，且两条生成路径行为不一致
- 位置：[provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/provider.ts#L257-L263)（HTTP 错误 → `""`）与 L306-L322（流式 → 抛出）；[orchestrator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.ts#L377-L382) / L440-L447（`""` 落到 `composeReport`）
- 影响：同一家模型挂掉时，聊天报错，Agent 却产出一份"演示质量"报告且不提示降级——用户以为模型正常，报告质量骤降且不可追溯。

### R-22 重启后不重建 API embedding 向量，检索静默退化为关键词
- 位置：[indexer.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/indexer.ts#L113-L133)
- 依据：`localEmbed` 仅在 `VECTOR_STORE=memory` 且模型为 `local` 时为真，其余情况不写向量；注释声明这是成本边界。
- 影响：pgvector 模式向量在 DB，没问题；但"memory + API embedding"组合重启后索引为空且不重建，用户唯一线索是文档上的 `vectorMissing`（且重启路径不会设置它），体验为"重启后什么都搜不到"。

### R-23 没有检索质量评估基线
- 位置：`tests/` 只有 api/db/functional/performance；`scripts/smoke/` 是功能冒烟（[test-hybrid-search.ts](file:///workspace/KnowledgeAI-klo5q03i/scripts/smoke/test-hybrid-search.ts) 等）；`src/lib/rag/*.test.ts` 是单测/属性测试
- 依据：全仓库没有 hit-rate / recall@k / MRR / 引用准确度的数据集与脚本，改切片、改权重、改 rerank 都无法量化对比。
- 影响：本轮 R-11~R-18 的任何调参都只能靠主观判断，违反"以评估结果说话"的改造原则；也无法回归验证 R-01/R-02 的修复收益。

## P3 — 低：局部缺陷与技术债

### R-24 rerank 索引解析 off-by-one 且可能返回少于 topK 的结果
- 位置：[reranker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/reranker.ts#L94)（传入 `candidates.length` 而非 `length-1`）、L99-L102（只按 LLM 返回的下标取，不补齐）
- 影响：越界下标被静默丢弃（无害）；若模型只回了 3 个下标而 `topK=5`，最终上下文只有 3 块，召回被动缩水。

### R-25 rerank 缓存无失效/无 TTL
- 位置：[reranker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/reranker.ts#L31-L43)
- 影响：键只含 `docId:chunkIndex`，文档正文被编辑后（chunk 序号不变）仍命中旧排序；进程级 LRU（100）也无指标可观测。

### R-26 修改 KB 切片参数不会重建已有索引
- 位置：[store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L426-L450)
- 影响：新设置只影响后续文档，同一 KB 内新旧切片策略混用；UI 没有"需重建"提示。

### R-27 `KbSettings.embeddingModel` 是无效配置
- 位置：[kb/types.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/types.ts#L43)、[store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L58)；实际恒用环境变量（[provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/provider.ts#L57-L73)）
- 影响：前端模型设置里的 embedding 字段同样不参与索引（这是有意的跨空间保护），但 KB 设置仍保存该值，容易让运维误判"换模型已生效"。

### R-28 请求里的 `maxSteps` 从未生效
- 位置：[run-handler.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/run-handler.ts#L75) 写入 task；[orchestrator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.ts#L353-L363) 未传给 `runGraph`；默认 50 见 [graph.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/graph.ts#L121)
- 影响：契约字段形同虚设，DB 里也持久化了，排查时容易误判。

### R-29 pgvector 写入逐条、无事务；清空先于校验
- 位置：[vector-index-pgvector.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/vector-index-pgvector.ts#L207-L225)
- 影响：大文档 N 次往返（同步串行），中途失败会留下"半篇文档"的向量；配合 R-04 的 `clearDoc` 先行，可能删了旧的没写新的。

### R-30 图片解析写死 `image/png`
- 位置：[parser.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/parser.ts#L192)
- 影响：JPG/WebP 走 vision 时 MIME 错误，部分 provider 会 400 后退回 OCR，白跑一次视觉调用（且 OCR 可能没有语言包）。

### R-31 标题层级跳跃会产生空 sectionPath 段
- 位置：[chunker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/chunker.ts#L125-L127)
- 依据：`sectionStack.length = level-1` 在层级从 1 跳到 4 时会拉长稀疏数组，`join(" > ")` 产出 `A >  >  > D`。
- 影响：前缀噪声进入 embedding 与引用展示；Word→Markdown 转换、OCR 文本较常见。

### R-32 改写结果未与原查询去重
- 位置：[query-rewrite.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/query-rewrite.ts#L75-L77)
- 影响：模型把原句也回显一遍时，原查询在 RRF 中被动获得双倍权重，融合偏离设计意图。

### R-33 死代码 / 随机占位值
- [generator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/generator.ts#L157-L181) `generateAsync` 仅测试使用（生产走 `generateStream`）；[conversation-context.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/conversation-context.ts#L57-L65) `buildHistoryMessages` 无调用方；[kb/store.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/kb/store.ts#L80-L84) `estimateChunks` 对 web 文档用 `Math.random()` 估切片数。
- 影响：阅读成本与误判风险；随机估算会短暂显示不一致的切片数（索引完成后才被真实值覆盖）。

## 回退路径（未配置 LLM）专项结论

基本完备：`rewriteQuery` 返回原查询（[query-rewrite.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/query-rewrite.ts#L54-L58)）、`rerank` 原序返回（[reranker.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/reranker.ts#L57-L61)）、`embed*` 落本地 2048 维哈希（[provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/provider.ts#L146-L186)）、生成走抽取式并保留引用（[generator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/generator.ts#L27-L89)）、图片走 OCR（[vision.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/rag/vision.ts#L52-L83)）、Agent 落到 `composeReport`（[orchestrator.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/agent/orchestrator.ts#L458-L501)）。

不成立/不完整的三处：
1. **流式生成没有回退**：`generateStream` 在 provider 报错时直接抛（[provider.ts](file:///workspace/KnowledgeAI-klo5q03i/src/lib/llm/provider.ts#L306-L322)），不会退回抽取式；只有"未配置"才走 demo。同一故障下 Agent 静默降级、聊天直接失败（R-21）。
2. **"降级"没有可观测信号**：`space-mismatch`、`isLLMEnabled=false`、demo 外部来源都没有进入 SSE 事件或文档字段（只有日志 + 部分 `vectorMissing`），用户无法区分"模型没配"和"模型挂了"。
3. **本地哈希的稳定性依赖进程状态**：`spaces`/`parent map`/BM25 都是 `globalThis`，重启后组合行为变化（R-06/R-07/R-14）。

## 建议的下一步（不涉及本次改动）

1. 先补评估基线：30~50 条"问题 → 期望命中文档/片段"的小集合，离线跑 recall@k / MRR / 引用准确率，再动切片与权重（对应 R-23）。
2. 补 3 个能复现上述缺陷的最小用例：换行边界丢字（R-01）、1536 维 + memory 后端（R-02）、embedding 失败后重建（R-04）；这三个用例的修复收益可以直接量化。
3. 明确 demo 数据边界：外部来源、Agent 报告在 demo 数据下必须在 API/SSE 层打标，不能出现在正式引用里（R-03）。
4. 给 LLM/embedding 调用统一超时与错误分类，再讨论重试与预算（R-09/R-10）。
