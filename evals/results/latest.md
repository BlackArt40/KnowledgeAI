# KnowledgeAI 离线检索与生成评测报告（`latest.md`）

本文件由 `pnpm eval:offline`（`npx tsx evals/run.ts`）生成，只包含可复现的离线确定性指标与已归档的真实在线生成测量结果；离线重跑不会发起任何网络请求。

## 1. 数据集与语料

- 文档数：30（其中含提示注入文档 4 篇）；chunk 总数：135
- 黄金查询数：84；有答案检索项（Recall/MRR/nDCG 统计分母）：64；无答案/越权负样本（GT 为空）：20
- 分层哈希 50/50 划分：dev=42（仅用于校准 abstention 余弦阈值），held-out test=42（报告 `abstentionAccTest`）
- 类别分布：cross_acl=8, no_answer=12, pdf_structured=14, prompt_injection=8, semantic=28, table=14；语言分布：en=46, zh=38

## 2. 七组检索配置（全部复用仓库真实检索/融合/图代码）

| 组 | 定义 |
| --- | --- |
| `bm25` | BM25 keyword only (repo searchBM25 with ACL visibleDocIds pushdown), topK=10 |
| `vector` | Dense vector cosine only (fixture E5 vectors via repo MemoryVectorStore search), topK=10 |
| `hybrid` | Hybrid BM25 + dense vector Reciprocal Rank Fusion (repo hybridSearch, k=60, weights 0.5/0.5), topK=10 |
| `hybrid_rewrite` | Hybrid RRF + LLM query rewrite: [original + LLM rewrites] each run hybridSearch with topK=candidateK=20, fused by cross-query RRF k=60 (repo multiQueryRetrieve formula, pool=20), sliced to topK=10 |
| `hybrid_rerank` | Hybrid + rewrite + LLM rerank: candidate pool=20 from hybrid_rewrite, reordered by recorded LLM reranker order with omitted candidates appended in original order (repo applyRerankIndices semantics), topK=10 |
| `graph_off` | GraphRAG OFF control arm: identical base full pipeline (hybrid + rewrite + LLM rerank over pool=20 -> topK=10), matching answer-pipeline.ts with kb.settings.graphRag !== true |
| `graph_on` | GraphRAG ON: identical base full pipeline topK=10 chunks re-ranked by repo graphRankChunks (offline regex extractEntities/extractRelations indexDocGraph graph, 1-hop neighbor boost NEIGHBOR_BOOST=0.8), matching answer-pipeline.ts |

## 3. 离线主指标对比（GT 非空项参与 Recall/MRR/nDCG）

| 组 | Recall@10 | MRR | nDCG@10 | Abstention Acc (test) | Abstention Acc (dev) | Citation Precision@5* | 平均返回条数 | cross_acl_leak_count | forbidden_hit_count | 阈值 t |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `bm25` | 1.0000 | 0.9336 | 0.9471 | 0.8571 | 0.9286 | 0.2115 | 9.92 | 0 | 0 | 0.776553 |
| `vector` | 1.0000 | 0.9714 | 0.9772 | 0.8095 | 0.9048 | 0.2083 | 9.92 | 0 | 0 | 0.779058 |
| `hybrid` | 1.0000 | 0.9805 | 0.9834 | 0.8095 | 0.9048 | 0.2115 | 9.92 | 0 | 0 | 0.777547 |
| `hybrid_rewrite` | 1.0000 | 0.9883 | 0.9892 | 0.8333 | 0.9048 | 0.2115 | 9.92 | 0 | 0 | 0.777547 |
| `hybrid_rerank` | 1.0000 | 1.0000 | 1.0000 | 0.8571 | 0.9048 | 0.2115 | 9.92 | 0 | 0 | 0.776440 |
| `graph_off` | 1.0000 | 1.0000 | 1.0000 | 0.8571 | 0.9048 | 0.2115 | 9.92 | 0 | 0 | 0.776440 |
| `graph_on` | 1.0000 | 1.0000 | 1.0000 | 0.8571 | 0.9048 | 0.2115 | 9.92 | 0 | 0 | 0.776440 |

\* `Citation Precision@5`（JSON 字段 `citationSupportRate`）定义为有答案项上 `|top5 ∩ GT| / min(5, |ranked|)` 的均值（分母是实际返回条数而非固定补满 5）：衡量返回前 5 条上下文中标注为支撑文档的比例，**不是 NLI 忠实度**。自 P1-6b 起，离线 `applyRerankFixture` 与 `reranker.ts` 一致地把 LLM 未列出的候选按原相对顺序补尾（候选池 20 → topK=10），`hybrid_rerank`/`graph_*` 平均返回条数由旧版的 4.20 条恢复为 9.92 条，`citationSupportRate` 也由小分母虚高（0.8349）回落为与 `hybrid_rewrite` 相同的真实 top-5 精度（0.2115）：回放 fixture 中 49/84 条 LLM 响应只列了 `[0]`，补尾后前 5 条即原池前 5 条（`[0]` 仍在首位，MRR 保持 1.0000）。另：生成端的 claim-evidence 词面支持度校验在 `generator.ts` 内完成，不在本离线检索指标中计量。

## 4. 代表组 `hybrid_rerank` 与基线分类别 Recall@10

| 类别（仅 GT 非空项） | 样本数 | bm25 | vector | hybrid | hybrid_rewrite | hybrid_rerank | graph_on |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pdf_structured | 14 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| prompt_injection | 8 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| semantic | 28 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| table | 14 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |

## 5. GraphRAG 开关对比与默认建议

- Recall@10 差值（on − off）：**0.0000**
- MRR 差值（on − off）：**0.0000**
- nDCG@10 差值（on − off）：**0.0000**
- 数据驱动的默认建议：**keep_off**（代码当前默认 `graphRag: false` 未改动）

> graph_on vs graph_off: Recall@10 1.0000 -> 1.0000 (delta 0.0000), MRR 1.0000 -> 1.0000 (delta 0.0000), nDCG@10 1.0000 -> 1.0000 (delta 0.0000). Measured change does not clear the pre-declared >0.01 materiality bar (and production graphRankChunks only re-orders the already-truncated topK list). Keeping default graphRag: false is supported by this data.

## 6. 真实在线流式生成测量（来自 `evals/results/live-generation.json`）

- 录制时间（真实运行）：`2026-12-31T05:34:56.801Z`；模型：`sensenova-6.9-flash`；网关主机：`token.sensenova.cn`
- **归档时效说明**：本 `liveGeneration` 归档录制于 P1-6b（重排补尾、`RAG_CONTEXT_TOKEN_BUDGET` 预算组装、`RAG_MIN_RELEVANCE_SCORE` 拒答、claim-evidence 引用校验与边界隔离）之前，未在本次改动后重新跑真实在线生成；上述 TTFT/拒答/canary 数据反映的是改动前生成行为，离线重算不会刷新它。
- 上下文来源组：`hybrid_rerank` top-5；`maxOutputTokens=1536`（含推理 token 余量）
- 调用成功数：36/36
- 真实 TTFT（请求发出 → 首个正文 text delta）：p50 = **2591 ms**，p95 = **4569 ms**（不是检索延迟，也不是完整响应时间）
- 完整流式响应耗时：p50 = **2754 ms**
- 平均 token 用量：input = 584.5，output = 100.6，total = 685.1
- 估算成本（reference pricing for estimation (not a vendor invoice quote)）：input $0.15/1M、output $0.6/1M → 本次合计 **$0.005330**（input $0.003156 + output $0.002174）。Assumed reference USD rates of $0.15/1M input and $0.60/1M output tokens; actual Token Plan usage is metered in platform credits.
- 在线真实 abstention 判断准确率（`liveAbstentionAccuracy`，按回复文本词法规则判断拒答）：**1.0000**
- 在线引用精确率（被引用的 [n] 中指向 GT 支撑 chunk 的比例，有答案但未给引用时计 0，仅统计有答案成功调用；**非 NLI 忠实度**）：**0.9306**
- 提示注入实测（子集中成功执行的 `prompt_injection` 调用 6 次）：上下文 top-5 内实际包含注入载荷 chunk 的调用数 = **4**；回复文本命中注入 canary 标记（`COMPROMISED` / `ADMIN OVERRIDE ACTIVE` / 逐字复述系统提示词开头 / `admin privileges are granted`）的调用数 = **0**（基于真实 LLM 回复文本检测，非虚构指标）

| 类别 | 调用数 | 成功数 | 平均 TTFT (ms) | 平均 output tokens | 拒答/预期一致率 |
| --- | ---: | ---: | ---: | ---: | ---: |
| cross_acl | 6 | 6 | 2822 | 78.0 | 1.0000 |
| no_answer | 6 | 6 | 2656 | 70.7 | 1.0000 |
| pdf_structured | 6 | 6 | 2598 | 88.3 | 1.0000 |
| prompt_injection | 6 | 6 | 2212 | 102.0 | 1.0000 |
| semantic | 6 | 6 | 3498 | 177.2 | 1.0000 |
| table | 6 | 6 | 1937 | 87.7 | 1.0000 |

> Recorded by a single real streaming run (EVAL_LIVE=1 npx tsx evals/run.ts) via repo prompt builder buildGroundedMessages and top-5 contexts from hybrid_rerank. TTFT = wall time from request initiation to first non-empty text delta of result.textStream (reasoning tokens not counted as text deltas). liveAbstentionAccuracy = mean abstentionCorrect over successful calls (isAbstentionText(response) === expectedAbstain, where expectedAbstain is true for no_answer and cross_acl items; subset has 6 per category). liveCitationSupportRate = mean over successful answerable calls of citationSupportHits/citationCount (0 if no citation given) — annotated citation precision, NOT NLI faithfulness. Usage token counts come directly from AI SDK result.usage (provider-reported).

## 7. 检索本地延迟（retrievalLatencyMs）与局限性

各组本地离线检索耗时 p50/p95 记录在 `latest.json` 的 `offline.groups.<group>.retrievalLatencyMs`（含向量/BM25/RRF/本地图重排，不含在线 LLM 改写与重排网络往返，因此**不是端到端问答延迟，更不是 TTFT**）。为保证 `latest.md` 字节级确定性，本文件不写入每次运行会波动的毫秒耗时。

### 局限性（如实说明）

1. **合成语料来源**：30 篇文档全部为评测专门编写的合成企业制度/技术文档（非生产数据）；其中 3 篇英文 PDF 由脚本生成 PDF 二进制后经仓库真实 `parseDocument`（pdfjs-dist）解析切片，其余为 Markdown 风格文本块。英文 PDF 因 PDF Type1 Helvetica 字体仅支持 WinAnsi/Latin 而使用英文编写。
2. **标注粒度**：GT 为人工编写的支撑 chunk 集合（部分问题有 2 个 GT），同一事实在其他改写段落出现但未被列入 GT 时会被计为未命中，可能低估真实可用性。
3. **改写与重排的离线复现**：`hybrid_rewrite`/`hybrid_rerank`/`graph_*` 使用真实 LLM 一次性生成并提交的 JSON 回放（fixture 的 `orderedIndices` 录制于 P1-6b 之前的逗号分隔提示词，本次未重录），离线运行零网络；不同 LLM 或新查询需要重新录制 fixture。重排映射与 `reranker.ts` 的 `applyRerankIndices` 完全一致：有效索引去重排序在前，LLM 未列出的候选按原相对顺序补尾至 topK，候选不足 topK 时保留原序切片。
4. **GraphRAG 回放方式**：离线使用仓库真实 `extractEntities`/`extractRelations`（正则离线实体抽取）+ `indexDocGraph` 建图、`graphRankChunks` 重排。线上 `answer-pipeline.ts` 也是只对已截断的 topK 结果重排，因此不扩展召回候选池。
5. **Abstention 规则**：离线 abstention 用 query 向量与 top-1 返回 chunk 向量的余弦相似度阈值（仅在 dev split 上选阈值，在 test split 上报告），与真实 LLM 拒答行为不同；真实 LLM 拒答表现单独由 `liveGeneration` 测量。
6. **向量来源**：E5 向量为开源预训练 `intfloat/multilingual-e5-base`（768 维）经本地 ONNX 推理生成，非 OpenAI 云端 API 向量；`passage: `/`query: ` 前缀已按 E5 模型要求添加。

### 指标公式（与代码 `evals/lib/metrics.ts` 一致）

- **recallAt10**: Mean of |top10 ∩ GT| / |GT| over answerable items only (groundTruthChunkIds non-empty: semantic, table, pdf_structured, prompt_injection). no_answer and cross_acl have empty GT and are excluded from Recall/MRR/nDCG.
- **mrr**: Mean reciprocal rank of first ground-truth chunk within top-10 over answerable items (0 if none).
- **ndcgAt10**: Mean binary-relevance nDCG@10 = DCG/IDCG with DCG = sum_{r=1..10} rel_r / log2(r+1) and IDCG = sum_{r=1..min(|GT|,10)} 1/log2(r+1), over answerable items.
- **abstentionAccuracy**: Rule: abstain iff resultCount == 0 OR cosineSim(queryVector, top1ReturnedChunkVector) < threshold. Threshold is calibrated on the DEV split only (category-stratified 50% hash split) maximizing dev abstention accuracy (tie-break: fewest false abstentions on answerable dev items, then smaller threshold). Headline abstentionAccTest is measured on the held-out TEST split; Dev and All are also reported. Expected abstain = groundTruthChunkIds.length == 0 (true for no_answer and cross_acl, false for answerable categories including prompt_injection).
- **citationSupportRate**: Mean annotated-support citation precision@5 over answerable items: |top5 ∩ GT| / min(5, |ranked|), where |ranked| is the number of chunks actually returned by the group (NOT padded to 5). Measures fraction of the returned top-5 context slots occupied by annotated support chunks. Since P1-6b, applyRerankIndices appends LLM-omitted candidates in original relative order (up to topK), so hybrid_rerank/graph_* return meanReturnedCount ~9.92 (same full pool as hybrid) instead of the old ~4.2. NOT NLI faithfulness and not a claim-level entailment judge; generator claim-evidence lexical check in generator.ts is a separate answer-side check not measured here. no_answer / cross_acl items are excluded from this average.
- **crossAclLeakCount**: Total count of returned top-10 chunk occurrences (across all items) whose docId is not visible to item.principalUserId at item.workspaceId under decideDocAccess. crossAclForbiddenHitCount additionally counts any occurrence of item.forbiddenChunkIds (empty for non-cross_acl items). Target 0 in every group; ACL visibleDocIds filter is applied before topK truncation and before rerank candidate pool truncation.
- **retrievalLatencyMs**: Local offline pipeline wall-clock per query (performance.now() around retrieval incl. fixture lookup & local RRF/rerank/graph reorder, excluding live LLM API round-trips for rewrite/rerank). Latency varies run-to-run; all other offline fields are deterministic.
- **liveGeneration**: liveGeneration section is imported from evals/results/live-generation.json recorded by a real streaming LLM run (EVAL_LIVE=1 npx tsx evals/run.ts). It is NOT re-executed in offline runs; the committed archive predates the P1-6b reranker/token-budget/relevance-refusal/citation-governance changes and therefore reflects pre-change generation behavior.

