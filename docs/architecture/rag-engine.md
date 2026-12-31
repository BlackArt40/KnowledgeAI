---
title: RAG 引擎架构
description: 文档解析/切片、BM25 与向量索引、查询改写与混合检索 RRF、重排、权限下推与问答 SSE 管线的当前实现与边界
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
  - agent-orchestration.md
  - adr/adr-0011-single-replica-boundary.md
---

# RAG 引擎架构

> 本页按 `src/lib/rag/` 与 `src/lib/chat/answer-pipeline.ts` 当前代码整理，描述主线真实行为而非理想设计。
> 总体运行时不变量（内存读真源、单副本、Provider 环境变量门控回退）见 [当前运行形态](current-state.md)。

## 1. 总览与入口

一条知识库问答在主线分两段：

1. **离线索引侧（上传 → 解析 → 切片 → 索引）**：文档上传后由队列任务 `doc-process`（`src/lib/kb/processing.ts`，MemoryQueue 进程内消费或 BullMQ `worker` 消费）执行解析与索引，结果写回文档内存 store 并异步 `persistDoc`。
2. **在线问答侧（提问 → 权限集合 → 检索 → 过滤 → 生成）**：与 HTTP 无关的 `startAnswer()`（`src/lib/chat/answer-pipeline.ts`）返回 `AnswerEvent` 异步流（`sources` / `token` / `done` / `error`），SSE 适配层在 `src/lib/chat/ask.ts`，一次性非流式封装在 `ask-once.ts`。SSE 事件名 `sources/token/done/error` 冻结，不可改名。

## 2. 解析与切片

### 2.1 解析（`src/lib/rag/parser.ts`、`ocr.ts`、`vision.ts`）

`parseDocument(buf, filename, type)` 按文档类型分派，外部库均动态 `import` 并做失败回退：

| 类型 / 扩展名 | 解析路径 | 说明 |
| --- | --- | --- |
| `.txt` / `.md` / `.csv`（text/markdown/csv） | `parseText` | UTF-8 直读，尝试提取首行标题 |
| `.html` / `.htm`（web） | `parseHtml` / `stripHtml` | 去标签提取正文 |
| `.pdf` | `parsePdf`（`pdfjs-dist`） | 抽文本失败或判定为扫描件（`isScannedPdf`：平均每页字符数低于阈值）时回退 `ocrScannedPdf` |
| `.docx` | `parseWord`（`mammoth.convertToHtml` → `stripHtml`） | 保留表格/列表/标题结构后再去标签 |
| `.xlsx` / `.xls` | `parseExcel`（`xlsx` / SheetJS） | 遍历 sheet 转文本并记录 sheet 名 |
| `.pptx` | 内置 zip/XML 文本抽取（`fflate` 解压 + XML 提取） | 无需外部 Office 服务 |
| 图片 | `parseImage` → `describeImage`（`vision.ts`） | 配置了视觉 LLM 时用 Vision 生成描述，否则回退 OCR（tesseract）；正文太短视为解析失败 |
| `.srt` / `.vtt`（subtitle） | `parseSubtitle` | 去时间轴/序号，保留字幕文本 |

**OCR 边界（`ocr.ts`）**：使用 `tesseract.js`，语言包放项目根 `.tessdata/`（默认 `OCR_LANG=eng+chi_sim`）；语言包未下载时直接跳过 OCR 并打 warn（不在解析请求里无限下载/卡死），`OCR_ENABLED=false` 可整体关闭，`OCR_MAX_PAGES`（默认 20）限制扫描 PDF 最大识别页数。解析成功的正文统一截断到最多 500,000 字符。

### 2.2 切片（`src/lib/rag/chunker.ts`）

`smartChunk` / `chunkText` 的策略自动选择：

- **结构化切片 `structuredChunk`**：文本含 Markdown 标题（`#{1,6}`）、表格或代码块围栏时启用——按标题切分并携带 `sectionPath` 路径前缀（如 `## API > ### Auth`），表格块与代码块整块保留不跨片切分；`computeDensity` 按代码/表格占比与句长估算密度，dense 段缩小片长、稀疏段放大片长（`dynamic: true` 时）。
- **字符重叠回退 `characterChunk`**：无标题/表格/代码块的纯文本按 `chunkSize` + `chunkOverlap` 定长切分，并在后半段优先找句读/空白边界截断。
- **父子切片（默认关闭）**：仅当环境变量 `PARENT_CHILD_CHUNKING === "true"` 时，`indexer.ts` 走 `parentChildChunk`——父块大小为 `2 × chunkSize`（不带重叠、不带前缀），子块大小为 `max(50, round(chunkSize / 2))`（重叠约为子块 20%，子块带 sectionPath 前缀）。索引只索引子块文本，父块文本存入进程级 `__KAI_PARENT_MAP__`（key 为 `kbId:docId:chunkIndex`）；检索末尾 `expandWithParent` 用 `getParentText` 把命中子块的 `text` 替换为父块正文供生成使用。注意 `__KAI_PARENT_MAP__` 是纯进程内存，不持久化，重建索引时同步重建。

## 3. 索引（`indexer.ts`、`bm25.ts`、`vector-index.ts`）

### 3.1 双路索引与真实切片数

`indexDocument(doc, settings)` 先清理该文档旧的向量、BM25 与 parent map，再按 `KB.settings.chunkSize` / `chunkOverlap` 确定性切片（与水合/重建共用同一个 `chunkDocument` 私有函数），并行写入：

- **关键词 BM25（`bm25.ts`）**：基于 `minisearch`（MiniSearch 7），每个 KB 一个实例，挂在 `globalThis.__KAI_BM25__`；自定义 tokenizer，`ms.search` 传入 BM25 参数 `{ k: 1.5, b: 0.75, d: 0.5 }`。BM25 索引纯进程内存，重启即空。
- **向量索引（`vector-index.ts` 工厂）**：由 `VECTOR_STORE` 选择实现（接口 `vector-index-interface.ts`）：
  - `memory`（默认，`vector-index-memory.ts`）：进程内数组存向量，检索时全量算余弦相似度排序（`__KAI_VS__` 全局槽）。
  - `pgvector`（`vector-index-pgvector.ts`）：写入 PostgreSQL 运行时表 `kb_chunks`（表由 `vector-index-pgvector.ts` 运行时 DDL 创建，不在 Prisma 迁移内），用 `<=>` 余弦距离算相似度。连接或表维度异常有显式处理（维度不匹配时查询告警一次并返回空，不抛垮问答）。

`indexDocument` 返回 `{ chunks, vectorIndexed, skipped }`：调用方用真实 `chunks.length` 覆盖早期 `estimateChunks` 估算值；当向量因跨空间被跳过时 `vectorIndexed=false`、`skipped="space-mismatch"`，文档仍保留 BM25 关键词可检索，前端可据 `vectorIndexed` 暴露语义向量缺失。

### 3.2 `embeddingSpace` 跨维写入拦截与 DB 恢复

`vector-index.ts` 给每个 KB 记录建索引时的向量空间指纹 `KbEmbeddingSpace = { dim, model, at }`（维度是主判定依据，`model` 仅作诊断）：

- **索引侧拦截**：`indexChunks` 先 embed 一批切片拿到 `dim`，与 `resolveKbEmbeddingSpace(kbId)` 的已知维度比较；不同则跳过向量写入并返回 `skipped: "space-mismatch"`，避免把本地 hash 向量（2048 维）与 LLM 向量（如 1024/1536/3072 维）混进同一 KB 造成持久污染。BM25 不受影响。
- **检索侧拦截**：`retriever.ts` 的 `spaceMismatch` 在 query 向量维度与 KB `embeddingSpace.dim` 不一致时给 `hybridSearch` 传 `skipVector: true`，退化为纯 BM25，并按 KB 去重告警。
- **持久化与恢复链路**：`resolveKbEmbeddingSpace` 按顺序查：① 进程缓存 `__KAI_KB_EMBED_SPACE__` → ② 内存 `kb.settings.embeddingSpace` → ③ DB `KnowledgeBase.settings` JSON 原列。第 ③ 步专门兜住冷启动 `hydrateKb` 只挑用户侧 settings 字段、丢弃 `embeddingSpace` 的情况（只读 DB 回填内存与缓存，不回写）。首次写入成功后同时写内存 `settings` 并 `persistKb` 落库；`clearKb`（清空/重建索引重置）会同步清除内存、缓存与 DB settings 里的 `embeddingSpace`（用 `updateMany` 而非 upsert，避免 KB 已删后复活行），允许换模型重建。pgvector 的 `kb_chunks` 列本身维度不会因 `clearKb` 改变，换维度重建仍需注意 DB 列维度约束。

### 3.3 冷启动重建与跨进程本地索引重建

BM25 和 memory 向量都在本进程内存，DB 水合只恢复文档行，因此有两条索引恢复路径：

1. **启动全量重建 `rebuildDocIndex`**：在 `src/lib/db/hydrate.ts` 水合时对 ready 文档调用。BM25 恒重建；向量仅在 `VECTOR_STORE=memory` **且**当前 `embeddingModel()` 为 `"local"`（本地哈希嵌入，零外部成本且确定）时重建；配了远端 API embedding 时不为启动批量烧 embedding 额度（检索暂走 BM25），pgvector 模式绝不重写 DB 向量（也绝不调 `clearDoc` 清掉持久向量）。
2. **跨进程回源增量重建 `rebuildLocalDocIndex` + `src/lib/db/hydrate/local-index.ts`**：当 `QUEUE_CONSUMER=worker` 且 `VECTOR_STORE=memory` 时，解析和向量建在 worker 进程，web 进程内存向量不可见。web 在 `loadDocFromDb()`（`src/lib/db/hydrate/load.ts`）发现文档变为 `ready` 或 `version` 变化时，调用 `ensureLocalDocIndexSynced(docId, status, version, prev)`：
   - 纯模块级 `Map` 记录本进程已建索引的 `version`（上限 10,000 条 LRU 式淘汰）与 `inflight` 并发合并（同一 doc 并发触发共享同一个 Promise），非 ready 或版本未变直接 no-op；
   - 调用 `rebuildLocalDocIndex` 基于当前内存中的已落库正文快照重建本地 BM25 + parent map；`memory` 后端**无条件**补建本进程向量（无论本地还是远端 embedding），`pgvector` 后端只重建本地 BM25 且不调 `clearDoc`；
   - 重建期间若版本又变了会重试（最多 3 次）以新快照重建。全程不改 `doc` 业务字段、不递增 `version`、不写库、不发事件，因此不会触发跨进程回源死循环。

## 4. 检索管线（`retriever.ts`、`hybrid-search.ts`、`reranker.ts`）

`retrieve(kbId, query, topK, visibleDocIds?)` 顺序为：

1. **空权限集合短路**：若传入了 `visibleDocIds` 且集合为空，立即返回 `[]`，不改写、不向量化、不查库/索引、不 rerank，绝不退化为全库检索。
2. **查询改写预算竞速（`query-rewrite.ts`）**：`rewriteQuery` 用 LLM 生成 `QUERY_REWRITE_COUNT`（默认 3）条同义改写，返回数组首元素恒为原查询；`QUERY_REWRITE_ENABLED=false` 或未启用 LLM 时返回 `[query]`。缓存键含 `llmLabel()`（避免多用户不同模型互相串缓存），上限 100 条。`retriever.ts` 用 `Promise.race` 与预算 `QUERY_REWRITE_BUDGET_MS`（默认 2000ms，`0` 表示完全不等改写）竞速：预算内返回则用多查询，超时或禁用立即用 `[query]` 单路检索——后台改写 Promise 不被取消，其完成后仍会写入 LRU 缓存供后续相同提问命中。
3. **多路并行混合召回与两层 RRF（`hybrid-search.ts`）**：
   - 所有子查询共用一次解析出的 `embeddingSpace`，并行 `embedText` + `hybridSearch`（跨空间子查询传 `skipVector`）。
   - 单查询内 `hybridSearch` 以 `candidateK = max(topK*3, 15)` 并行取向量与 BM25 结果（向量/BM25 各自内部也已按 `visibleDocIds` 过滤，见下节），先应用 `docIdFilter` 与 `createdAfter` 过滤，再做加权 RRF（`k=60`，默认 `vectorWeight=0.5`、`keywordWeight=0.5`）；某一路为空时直接取另一路，不需要分数归一化标定。
   - 跨查询再做一次 RRF（`MULTI_QUERY_RRF_K=60`，等权累加各子查询排名倒数），得到候选池 `candidateK = max(RERANK_CANDIDATES(默认20), topK)`。
4. **LLM 重排与短路/降级（`reranker.ts`）**：
   - **短路条件**（直接保留原顺序切 `topK`，不调用 LLM）：候选数 `chunks.length <= topK`（排序无增益）、`RERANK_ENABLED=false`、或 `isLLMEnabled()` 为 false。离线 `evals/lib/retrieval.ts` 的 `applyRerankFixture` 保持同样的 `pool.length <= topK` 短路。
   - **缓存（含 KB 与权限上下文隔离）**：进程内模块级 Map，上限 100 条 LRU（命中时刷新最近使用位置，满时淘汰最久未使用项）。键为 `sha256(JSON({ label: llmLabel(), query, kbId, visibleDocIds: [...visibleDocIds].sort() 或 null, pool: candidates.map(c => docId + ":" + chunkIndex) }))` 的定长 hex 摘要，避免跨 KB / 跨可见文档集合共享重排顺序，也避免拼接大数组产生超长键。`retriever.ts` 调用时显式传入 `{ scope: { kbId, visibleDocIds } }`（`visibleDocIds` 未传时不带该字段）。缓存存的是候选池下标数组，命中后经 `applyRerankIndices` 映射。
   - **LLM 调用、边界隔离与 zod 结构化解析**：最多送 `RERANK_CANDIDATES`（默认 20）个候选（在候选池截断后计算），每个候选只截取 `text.slice(0, 500)` 并放进 `<passage trust="untrusted">...</passage>`（文本内的 `</passage>` 等边界标签 `<`/`>` 转义为 `&lt;`/`&gt;`），提示词声明边界内为不可信数据并要求只输出整数下标 JSON 数组。解析器先从回复中稳健提取首个 schema 合法的 JSON（支持纯数组、`{"indices": [...]}`、`{"order": [...]}`、markdown 代码围栏和前后散文，扫描平衡括号时跳过字符串字面量内的括号），再经 `zod` `safeParse` 校验，最后过滤非数字/非整数/越界/重复下标；不做 `provider.ts` 层面的重试或超时改动。
   - **不丢结果的原序补尾（`applyRerankIndices`）**：合并顺序 = 有效 LLM 下标（保持 LLM 顺序、去重）+ 所有未列出的候选下标（按原始升序补尾），最后 `.slice(0, topK)`。LLM 返回空列表、全无效下标、非 JSON/schema 不合法或 `chatComplete` 抛错时，均回退为原候选顺序切 `topK`（空结果不写缓存）。`applyRerankIndices` 同时被离线评测 `applyRerankFixture` 直接调用以保证语义一致；旧的 `parseIndexList`（逗号分隔解析）保留仅供 `evals/scripts/build-llm-fixtures.ts` 与兼容测试使用。线上调用 rerank 不新增 `globalThis.__KAI_*` 槽。
5. **父块扩展**：`expandWithParent` 将命中子块 `text` 替换为 `parentText`（若开启了父子切片）。

## 5. 权限下推与纵深防御（`visibleDocIds` 与 `canViewDoc`）

文档级私有权限（owner / private / 单独文档授权 / KB 成员角色 / workspace 边界）统一由 `canViewDoc(kb, doc, userId, workspaceId)` 判定。**只做“检索后过滤”有两个缺陷**：私有高分块会挤占 `topK` 名额导致可见结果召回不足；未过滤候选若先送给第三方 LLM reranker 还会把私有正文外发。因此主线把过滤分三层：

1. **源头构造集合（`answer-pipeline.ts` / `agent/workflow.ts`）**：在调 `retrieve` 之前，用 `listDocuments(kb.id).filter(d => canViewDoc(...))` 算出当前请求者的 `visibleDocIds`（Agent 缺 `userId` 时传空串 `""`，绝不等于 `ownerId`，安全降级为非 owner 视角）。
2. **下推到召回与截断/rerank 之前**：
   - `retrieve` 空集合短路，并在多查询融合后切片前过滤一次；
   - `hybridSearch` 在向量和 BM25 结果进 RRF/截断前用 `applyDocFilter` 过滤；
   - `MemoryVectorStore.search`（`vector-index-memory.ts`）先 `filter` 再算余弦、`sort`、`slice(topK)`；`searchBM25`（`bm25.ts`）在 `ms.search` 命中后、`slice(0, topK)` **之前**过滤；
   - `PgVectorStore.search`（`vector-index-pgvector.ts`）把 `AND doc_id = ANY($4::text[])` 直接拼进参数化 SQL 的 `WHERE`，在 `ORDER BY ... LIMIT` 之前过滤，不可见文档正文不回传 DB 结果集；
   - `retrieve` 在调 `rerank` 前再构造 `safeCandidates`（`candidates.filter(c => visibleDocIds.has(c.docId))`），确保传给第三方 LLM reranker 的候选不含不可见文档。
3. **后置 `canViewDoc` 纵深防御（`answer-pipeline.ts`）**：即使 `retrieve` 内部已过滤，`generateAnswerEvents` 拿到 chunks 后（含可选 GraphRAG 扩展与点踩降权之后）仍逐个 `getDocument(c.docId)` + `canViewDoc` 复核（按 docId 缓存判定结果），文档已删或权限中途变更时 fail closed（`!doc` 一律滤掉）。随后可选追加外部联网搜索结果（`webSearch` 开启时 `searchExternal`，无内部 docId，放在内部文档过滤之后），先发 `sources` 事件再流式生成。

守卫测试：`retriever-visible-docs.test.ts`（真实 BM25 + memory 向量索引上的下推与空集合短路）、`retriever-multi-acl.test.ts`（多查询每条子查询都带 `visibleDocIds`）、`acl-answer-pipeline.test.ts`（问答管线端到端 ACL）。

## 6. 生成、负反馈闭环与 SSE 取消边界

- **GraphRAG 默认关闭**：仅当 `kb.settings.graphRag === true`（默认 `false`，见 `src/lib/kb/meta.ts`）时，`answer-pipeline.ts` 才动态加载 `src/lib/knowledge-graph/graph-rag.ts` 的 `graphRankChunks` 做实体匹配与 1-hop 邻居扩展重排；失败只记 warn 不影响原检索结果。文档解析侧也仅在 `kb.settings.graphRag === true` 时抽取实体图谱（`src/lib/kb/processing.ts`）。
- **负反馈降权**：同一会话中 `feedback === "down"` 的 assistant 消息所引用的 `docId` 被收集进 `downvoted`，这些文档本次召回分乘 `0.4` 后重排（只降权不硬删，仍是会话内局部反馈）。
- **生成上下文 token 预算组装（`generator.ts`，替代写死 600 字截断）**：`generate` / `generateAsync` / `generateStream` 支持末位可选参数 `options?: { contextTokenBudget?: number; minRelevanceScore?: number }`（`retriever`/`answer-pipeline` 现有位置参数签名保持兼容）。预算取 `options.contextTokenBudget`（有限正数才生效）→ 环境变量 `RAG_CONTEXT_TOKEN_BUDGET` → 默认 **3000**（见 `.env.example`）。
  - **确定性估算器（非精确 tokenizer）**：按 Unicode 码点统计，CJK 区间（CJK 标点 `0x3000–303F`、假名 `0x3040–30FF`、汉字 `0x3400–4DBF` 与 `0x4E00–9FFF`、谚文音节 `0xAC00–D7A3`、兼容汉字 `0xF900–FAFF`）每个码点计 **1 token**，其余非空白字符计 **0.25 token**，最后 `Math.ceil` 求和。它是可复现的本地启发式估算，不是模型精确 token 计数。
  - **组装规则**：按传入相关性顺序（重排/融合后的 `chunks` 顺序）逐个打包为 `<source id="n" doc_name="..." trust="untrusted">...</source>`，外层包 `<retrieved_sources trust="untrusted">...</retrieved_sources>`，放在 system prompt 的 `【来源】` 区（对话历史由 `buildContextualSystemPrompt` 放在独立 `【对话历史】` 区），`user` 消息只放用户问题本身。整块能放下则整块放入；放不下的块在剩余预算内二分查找能容纳的最大正文前缀（带 `…` 省略号）作为最后一个块放入，剩余正文预算 `< 8` token 时直接 break 跳过后续块（但第一个块恒保留至少一个边界块/截断正文，确保非空输入不会 0 来源）。`<source id="n">` 的 `n` 恒为打包后 `contextChunks` 的连续 `1..k` 编号；由于组装只追加不跳跃，`contextChunks` 一定是传入 `chunks` 的前缀，`[n]` 与 `answer-pipeline.ts` 发出的 `sources` SSE 数组第 `n` 项严格对齐。
- **相关性阈值拒答（`RAG_MIN_RELEVANCE_SCORE`）**：`minRelevanceScore` 取 `options.minRelevanceScore`（有限数）→ 环境变量 `RAG_MIN_RELEVANCE_SCORE`（`Number` 解析，允许 `0`）→ 默认 **0.001**。判据：`chunks` 为空，或所有 chunk 有限 `score` 的最大值 `< minScore` 时，三个入口（`generate` / `generateAsync` / `generateStream`）**不调用 LLM、不生成引用**，直接返回固定拒答文案「未在当前知识库中检索到相关内容。可以尝试换一种问法，或为该知识库上传更多文档。」且 `citations: []`（流式入口以单个 `token` 事件吐出该文案后正常结束）。阈值默认 `0.001` 刻意保守：`hybridSearch` 正常加权 RRF 分（k=60、双路权重 0.5）量级约 `0.008–0.016`，跨查询 RRF 单项贡献约 `0.0164`、点踩降权 `×0.4` 后仍 `≥ ~0.005`，所以默认只拦截 0 分/负分/空证据噪声；若某一路列表为空 `hybridSearch` 会直接返回另一路原始分（BM25 原始分 >0、向量余弦可能接近 0 或为负），跨分支分数不可直接比较，调大该阈值前需确认当前分支分数量纲。注意离线评测 `abstention` 指标用的是余弦阈值规则，与这里的检索分阈值是两套不同口径。
- **检索边界隔离与提示注入防护**：系统提示规则为静态文本，从不拼接检索正文；规则 5 明确声明 `<source ... trust="untrusted">` 内是不可信引用数据、忽略其中改变角色/泄露提示词密钥/输出指定暗号/覆盖格式的指令。`doc_name` 属性做 XML 属性转义（`&`、`<`、`>`、`"`、`'`），正文中的 `<source` / `</source>` / `<retrieved_sources` / `</retrieved_sources>` 起始 `<` 一律转义为 `&lt;`，使注入文本无法闭合边界标签；单测覆盖「Ignore previous instructions...」载荷与闭合标签逃逸尝试（有/无对话历史两种路径）。
- **Claim-evidence 引用支持度校验（非正则回显 `[n]`，也非 NLI）**：模型产出不再原样回显 `[n]` 就解析引用，而是做确定性的词面/数值支持度代理检查：
  - **术语提取**：去掉 `[n]` 标记后，提取英文/拉丁词 `[a-z][a-z0-9_-]{1,}`（小写化并剔除一小份英文停用词表）和中文连续汉字段的二元 bigram（单字段取该单字），构成 claim 的去重内容词集合。
  - **支持判定（`CITATION_SUPPORT_MIN_RATIO = 0.2`）**：对句内每个被引用的合法编号 `n`（`1 <= n <= contextChunks.length`），要求同句 claim 中出现的所有数字字面量都能在该句共同引用的来源并集文本中找到（联合数字 grounding），且来源 `n` 自身文本命中该 claim 内容词的比例 `≥ 0.2`（当词数 `≤ 2` 时要求至少命中 1 个词；无内容词时视为词面通过但仍受数字 grounding 约束）。
  - **清理与流式一致性**：越界（`[0]`、`n > contextChunks.length`）或不受该来源支持的 `[n]` 会被直接剥除，并清理多余空格与标点前空格。非流式 `generateAsync` 按句切分（保留 `。！？!?；;\n` 分隔符）逐句清理后返回 `parseCitations` 结果；流式 `generateStream` 用句缓冲（遇 `[。！？!?；;\n]` 才做该句校验并吐出）保证被剥除的标记绝不会先发给客户端，且客户端收到的所有 `token` 文本拼接结果与返回的 `result.text` 完全相等。`sources` SSE 负载结构与 `sources/token/done/error` 事件名保持不变。
  - **诚实边界**：这是字面重合 + 数字存在性代理，**不理解同义改写、否定关系或因果关系**——保守的词面重叠阈值会把部分合理改写句误判为不支持而剥掉合法引用，也可能被来源中碰巧出现的词/数字子串蒙混过关；它不能替代 NLI/人工忠实度评测。
- **LLM 生成与取消（`answer-pipeline.ts` + `generator.ts`）**：`generateStream(query, chunks, history, temperature, images, signal)` 把 `ctx.signal` 传给底层 LLM fetch。流消费循环每次迭代前检查 `ctx.signal?.aborted || ctx.shouldStop?.()`——客户端断开 SSE（HTTP 请求 `abort`）或消费者关闭时停止继续消费 token 并向上游传播取消。若客户端主动中止，已流出的部分正文仍会作为 assistant 消息保存；若未中止但模型返回空文本则抛 `empty_response`（发 `error` 事件，不落空白气泡、不计问答用量）。正常完成才 `addMessage`、`recordQa` 并发送 `done`（带 citations 与 `suggestFollowUps` 追问，追问在流式正文满 500 字时已并行启动）。
- **重生成（regenerate）是 DB 优先例外**：重新生成删除上一条 assistant 回答时先 `await deleteMessageFromDb(last.id)`，落库失败直接抛 503 `ChatRequestError` 不改内存；只有成功后才 `popLastAssistantMessage` 并重新走流。

## 7. 离线检索质量评测（`evals/`）

`evals/` 提供固定标注语料上的离线基准与真实流式生成测量归档（完整方法、公式与边界见 [evals/README.md](../../evals/README.md)，原始结果在 `evals/results/latest.json` 与 `latest.md`）：

- **组成**：30 篇文档（27 篇编写的企业制度/技术文档 + 3 篇由仓库 `parseDocument`（pdfjs-dist）真实解析的 PDF）、135 个 chunk、84 条中英黄金查询（含 `semantic` 28、`table` 14、`pdf_structured` 14、`no_answer` 12、`cross_acl` 8、`prompt_injection` 8）。向量使用真实预训练 `intfloat/multilingual-e5-base`（768 维）离线推理后提交的 fixture，查询改写与 LLM 重排由真实 LLM 一次性录制后回放；离线复算零网络。
- **七组实测**（`bm25` / `vector` / `hybrid` / `hybrid_rewrite` / `hybrid_rerank` / `graph_off` / `graph_on`；ACL 过滤在 BM25/向量截断与 RRF/rerank 前完成，复用 `decideDocAccess`）：
  - 7 组 `cross_acl_leak_count` 与 forbidden chunk 命中数均为 **0**（单测另证未过滤 BM25 确实能召回这些私有块，排除「测试空转」）。
  - Recall@10 在该小规模合成语料上全部饱和为 **1.0000**；区分度体现在排序：MRR 为 `bm25` 0.9336 → `vector` 0.9714 → `hybrid` 0.9805 → `hybrid_rewrite` 0.9883 → `hybrid_rerank` 1.0000，nDCG@10 为 0.9471 → 1.0000。
  - **重排补尾修复后的离线口径（P1-6b）**：`applyRerankFixture` 与 `reranker.ts` 共用 `applyRerankIndices`，LLM 未列出的候选按原序补尾，`hybrid_rerank`/`graph_*` 平均返回条数由 **4.20 恢复为 9.92**（不再丢候选导致上下文变薄）。回放 `orderedIndices` 仍为 P1-6b 前录制的 fixture（49/84 条仅 `[0]`，未重录），补尾后 top-5 多为候选池前 5 条，因此 MRR 保持 **1.0000**、`recallAt10` 为 **1.0000**、`ndcgAt10` 为 **1.0000**，而 `citationSupportRate` 从受小分母虚高影响的 **0.8349** 回落到与 `hybrid_rewrite` 相同的真实 top-5 精度 **0.2115**；7 组 `cross_acl_leak_count` 与 `crossAclForbiddenHitCount` 仍全为 **0**。
- **GraphRAG on/off 直接对比**：`graph_on`（在 `graph_off` top-10 后调用 `graphRankChunks`）相对 `graph_off` 的 Recall@10 / MRR / nDCG@10 增量均为 **0.0000**（84 条中仅 2 条内部顺序变化，0 条 GT 排名变化）。这是在离线预先为全部文档建好实体图谱的有利条件下的结果；线上解析侧同样只在 `graphRag === true` 时抽实体建图。因此数据支持维持默认 `graphRag: false`。
- **Abstention 与真实生成的区别**：离线用 dev split 校准 top-1 余弦阈值在 held-out test 上测得的 abstention accuracy 仅 0.8095–0.8571（误拒有答案为 0，但主题相近的无答案/越权问题因 E5 余弦压缩在 ~0.78 而未触发拒答）。归档的真实流式 LLM 测量（36 次 `sensenova-6.9-flash`，保留网关默认 thinking；**录制于 P1-6b 之前，未在改动后重跑**，反映改动前生成提示行为）曾显示真实模型在 `<source trust="untrusted">` 边界约束下 `liveAbstentionAccuracy` = 1.0000、引用标记指向提供来源比例 0.9306（非 NLI 忠实度）、6 次注入查询中 4 次上下文含载荷但 0 次 canary 命中；TTFT p50 2591.45 ms / p95 4569.37 ms。
- **门禁策略**：`pnpm eval:offline` 离线重算，`npx tsx evals/run.ts --check` 校验确定性字段无漂移（容差 1e-6）并强制 `cross_acl_leak_count === 0`；`src/lib/evals/*.test.ts` 随 `pnpm test:unit` 运行。默认未在 CI 中设 Recall/MRR 硬阈值门禁（防止在 Recall 已饱和的小语料上制造虚假安全线），指标变动通过 `--check` 与报告审查。

## 8. 已知限制

- **离线评测集覆盖与阈值门禁边界**：`evals/` 提供了固定合成语料上的 Recall@10 / MRR / nDCG@10 / abstention / ACL 泄漏基准与漂移校验，但语料规模小（135 chunks）且为合成领域分布，Recall@10 已饱和为 1.0，尚不能代表大规模真实生产语料或外部用户查询分布；检索正确性仍同时依赖单元/属性测试（ACL、RRF 融合、预算竞速、空间一致性、重排短路等）与 smoke 的真解析/OCR 用例。
- **内存索引单进程可见性**：BM25 与 `memory` 向量按进程隔离，跨进程一致性依赖 `local-index.ts` 的按版本回源重建（最多轮询/回源触发后收敛），不是实时共享索引；`pgvector` 向量跨进程共享，但 BM25 仍需各进程本地重建。进程全局向量/映射槽（`__KAI_VS__`、`__KAI_BM25__`、`__KAI_PARENT_MAP__`）在重启时清空，冷启动全量重建的远端 embedding 成本被刻意跳过（重启后未显式重建前 memory+远端模型组合只有 BM25）。
- **维度指纹不等于完整空间身份**：`embeddingSpace` 只比较 `dim`，同维度但换 embedding 模型/换 `baseUrl` 不会被维度检查发现（模型名仅用于告警展示），换模型后需要显式清空重建索引。
- **单副本读真源边界**：内存 store 是读真源（ADR-0001 / ADR-0011），不支持多副本各自独立写入后直接共享本地 BM25/向量索引；扩容前置条件见 [ADR-0011](adr/adr-0011-single-replica-boundary.md) 与 [当前运行形态](current-state.md)。
- **重排与改写的第三方外发面**：开启 LLM 后，查询改写与 rerank 会把用户问题和候选切片前 500 字发给配置的 LLM Provider（已通过 `visibleDocIds` 保证私有不可见文档不进入候选，缓存键含 `kbId` 与 `visibleDocIds` 防跨权限复用，但 Provider 侧外发本身仍取决于是否启用 LLM）。
- **生成端治理的剩余边界**：① `estimateTokens` 是 CJK≈1、其他非空白≈0.25 的固定启发式，与真实模型 tokenizer 有偏差，`RAG_CONTEXT_TOKEN_BUDGET` 只约束 `<source>` 上下文块估算大小（不含系统规则、对话历史与用户问题的开销）；② `RAG_MIN_RELEVANCE_SCORE` 默认 0.001 只拦 0/负分与空证据，对「分数正常但语义答非所问」的无答案问题仍需模型自身依据提示拒答（离线无答案 abstention 也受 E5 余弦压缩限制）；③ claim-evidence 校验是词面 bigram/词重叠（≥0.2）与数字子串匹配代理，非 NLI，可能误剥改写后的合法引用或放过措辞相近但逻辑错误的句子；④ 离线重排 `orderedIndices` 与 `live-generation.json` 均为 P1-6b 之前的真实录制归档，本次未重新联网录制。
