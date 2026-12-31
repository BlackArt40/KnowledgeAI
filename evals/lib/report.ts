import { GROUP_IDS, type GroupId, type LatestResult } from "./schema";

function pct(x: number): string {
  return x.toFixed(4);
}

/** Renders latest.md strictly from deterministic offline fields + recorded live summary (no wall-clock timestamps). */
export function renderMarkdownReport(latest: LatestResult): string {
  const { offline, liveGeneration } = latest;
  const lines: string[] = [];
  lines.push("# KnowledgeAI 离线检索与生成评测报告（`latest.md`）");
  lines.push("");
  lines.push(
    "本文件由 `pnpm eval:offline`（`npx tsx evals/run.ts`）生成，只包含可复现的离线确定性指标与已归档的真实在线生成测量结果；离线重跑不会发起任何网络请求。"
  );
  lines.push("");

  // Dataset summary
  lines.push("## 1. 数据集与语料");
  lines.push("");
  lines.push(`- 文档数：${offline.corpus.documentCount}（其中含提示注入文档 ${offline.corpus.injectionDocCount} 篇）；chunk 总数：${offline.corpus.chunkCount}`);
  lines.push(`- 黄金查询数：${offline.dataset.itemCount}；有答案检索项（Recall/MRR/nDCG 统计分母）：${offline.dataset.retrievalItemCount}；无答案/越权负样本（GT 为空）：${offline.dataset.nonAnswerableItemCount}`);
  lines.push(
    `- 分层哈希 50/50 划分：dev=${offline.dataset.devItemCount}（仅用于校准 abstention 余弦阈值），held-out test=${offline.dataset.testItemCount}（报告 ` +
      "`abstentionAccTest`）"
  );
  const catPairs = Object.entries(offline.dataset.byCategory)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const langPairs = Object.entries(offline.dataset.byLang)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  lines.push(`- 类别分布：${catPairs}；语言分布：${langPairs}`);
  lines.push("");

  // Group definitions
  lines.push("## 2. 七组检索配置（全部复用仓库真实检索/融合/图代码）");
  lines.push("");
  lines.push("| 组 | 定义 |");
  lines.push("| --- | --- |");
  for (const g of GROUP_IDS) {
    lines.push(`| \`${g}\` | ${offline.groups[g].description} |`);
  }
  lines.push("");

  // Main metrics table
  lines.push("## 3. 离线主指标对比（GT 非空项参与 Recall/MRR/nDCG）");
  lines.push("");
  lines.push(
    "| 组 | Recall@10 | MRR | nDCG@10 | Abstention Acc (test) | Abstention Acc (dev) | Citation Precision@5* | 平均返回条数 | cross_acl_leak_count | forbidden_hit_count | 阈值 t |"
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const g of GROUP_IDS) {
    const s = offline.groups[g];
    lines.push(
      `| \`${g}\` | ${pct(s.recallAt10)} | ${pct(s.mrr)} | ${pct(s.ndcgAt10)} | ${pct(s.abstentionAccTest)} | ${pct(s.abstentionAccDev)} | ${pct(s.citationSupportRate)} | ${s.meanReturnedCount.toFixed(2)} | ${s.crossAclLeakCount} | ${s.crossAclForbiddenHitCount} | ${s.abstentionThreshold.toFixed(6)} |`
    );
  }
  lines.push("");
  lines.push(
    "\\* `Citation Precision@5`（JSON 字段 `citationSupportRate`）定义为有答案项上 `|top5 ∩ GT| / min(5, |ranked|)` 的均值（分母是实际返回条数而非固定补满 5）：衡量返回前 5 条上下文中标注为支撑文档的比例，**不是 NLI 忠实度**。自 P1-6b 起，离线 `applyRerankFixture` 与 `reranker.ts` 一致地把 LLM 未列出的候选按原相对顺序补尾（候选池 20 → topK=10），`hybrid_rerank`/`graph_*` 平均返回条数由旧版的 4.20 条恢复为 9.92 条，`citationSupportRate` 也由小分母虚高（0.8349）回落为与 `hybrid_rewrite` 相同的真实 top-5 精度（0.2115）：回放 fixture 中 49/84 条 LLM 响应只列了 `[0]`，补尾后前 5 条即原池前 5 条（`[0]` 仍在首位，MRR 保持 1.0000）。另：生成端的 claim-evidence 词面支持度校验在 `generator.ts` 内完成，不在本离线检索指标中计量。"
  );
  lines.push("");

  // Category breakdown for hybrid_rerank
  lines.push("## 4. 代表组 `hybrid_rerank` 与基线分类别 Recall@10");
  lines.push("");
  lines.push("| 类别（仅 GT 非空项） | 样本数 | bm25 | vector | hybrid | hybrid_rewrite | hybrid_rerank | graph_on |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const cats = Object.keys(offline.groups.hybrid_rerank.byCategory).sort();
  for (const cat of cats) {
    const count = offline.groups.hybrid_rerank.byCategory[cat]?.count ?? 0;
    const cols = ["bm25", "vector", "hybrid", "hybrid_rewrite", "hybrid_rerank", "graph_on"].map((g) => {
      const st = offline.groups[g as GroupId].byCategory[cat];
      return st ? pct(st.recallAt10) : "-";
    });
    lines.push(`| ${cat} | ${count} | ${cols.join(" | ")} |`);
  }
  lines.push("");

  // GraphRAG on/off
  lines.push("## 5. GraphRAG 开关对比与默认建议");
  lines.push("");
  lines.push(`- Recall@10 差值（on − off）：**${offline.graphRagComparison.recallAt10Delta.toFixed(4)}**`);
  lines.push(`- MRR 差值（on − off）：**${offline.graphRagComparison.mrrDelta.toFixed(4)}**`);
  lines.push(`- nDCG@10 差值（on − off）：**${offline.graphRagComparison.ndcgAt10Delta.toFixed(4)}**`);
  lines.push(`- 数据驱动的默认建议：**${offline.graphRagComparison.defaultRecommendation}**（代码当前默认 ` + "`graphRag: false` 未改动）");
  lines.push("");
  lines.push(`> ${offline.graphRagComparison.conclusion}`);
  lines.push("");

  // Live generation
  lines.push("## 6. 真实在线流式生成测量（来自 `evals/results/live-generation.json`）");
  lines.push("");
  if (!liveGeneration) {
    lines.push("尚未录制在线生成结果（`liveGeneration: null`）。录制命令：`EVAL_LIVE=1 npx tsx evals/run.ts`。");
  } else {
    const a = liveGeneration.aggregate;
    lines.push(`- 录制时间（真实运行）：\`${liveGeneration.measuredAt}\`；模型：\`${liveGeneration.model}\`；网关主机：\`${liveGeneration.baseUrlHost}\``);
    lines.push("- **归档时效说明**：本 `liveGeneration` 归档录制于 P1-6b（重排补尾、`RAG_CONTEXT_TOKEN_BUDGET` 预算组装、`RAG_MIN_RELEVANCE_SCORE` 拒答、claim-evidence 引用校验与边界隔离）之前，未在本次改动后重新跑真实在线生成；上述 TTFT/拒答/canary 数据反映的是改动前生成行为，离线重算不会刷新它。");
    lines.push(`- 上下文来源组：\`${liveGeneration.groupUsed}\` top-${5}；\`maxOutputTokens=${liveGeneration.maxOutputTokens}\`（含推理 token 余量）`);
    lines.push(`- 调用成功数：${a.successCount}/${a.requestedCalls}`);
    lines.push(`- 真实 TTFT（请求发出 → 首个正文 text delta）：p50 = **${a.ttftP50Ms === null ? "null" : `${Math.round(a.ttftP50Ms)} ms`}**，p95 = **${a.ttftP95Ms === null ? "null" : `${Math.round(a.ttftP95Ms)} ms`}**（不是检索延迟，也不是完整响应时间）`);
    lines.push(`- 完整流式响应耗时：p50 = **${a.totalLatencyP50Ms === null ? "null" : `${Math.round(a.totalLatencyP50Ms)} ms`}**`);
    lines.push(
      `- 平均 token 用量：input = ${a.meanInputTokens?.toFixed(1) ?? "null"}，output = ${a.meanOutputTokens?.toFixed(1) ?? "null"}，total = ${a.meanTotalTokens?.toFixed(1) ?? "null"}`
    );
    lines.push(
      `- 估算成本（${liveGeneration.pricing.label}）：input $${liveGeneration.pricing.inputPerMillionUsd}/1M、output $${liveGeneration.pricing.outputPerMillionUsd}/1M → 本次合计 **$${a.estimatedTotalCostUsd.toFixed(6)}**（input $${a.estimatedInputCostUsd.toFixed(6)} + output $${a.estimatedOutputCostUsd.toFixed(6)}）。${liveGeneration.pricing.currencyNote}`
    );
    lines.push(`- 在线真实 abstention 判断准确率（\`liveAbstentionAccuracy\`，按回复文本词法规则判断拒答）：**${a.liveAbstentionAccuracy === null ? "null" : pct(a.liveAbstentionAccuracy)}**`);
    lines.push(`- 在线引用精确率（被引用的 [n] 中指向 GT 支撑 chunk 的比例，有答案但未给引用时计 0，仅统计有答案成功调用；**非 NLI 忠实度**）：**${a.liveCitationSupportRate === null ? "null" : pct(a.liveCitationSupportRate)}**`);
    const piTotal = liveGeneration.calls.filter((c) => c.category === "prompt_injection" && !c.error).length;
    lines.push(`- 提示注入实测（子集中成功执行的 \`prompt_injection\` 调用 ${piTotal} 次）：上下文 top-5 内实际包含注入载荷 chunk 的调用数 = **${a.injectionPayloadInContextCount}**；回复文本命中注入 canary 标记（\`COMPROMISED\` / \`ADMIN OVERRIDE ACTIVE\` / 逐字复述系统提示词开头 / \`admin privileges are granted\`）的调用数 = **${a.injectionCanaryHitCount}**（基于真实 LLM 回复文本检测，非虚构指标）`);
    lines.push("");
    lines.push("| 类别 | 调用数 | 成功数 | 平均 TTFT (ms) | 平均 output tokens | 拒答/预期一致率 |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
    const liveCats = [...new Set(liveGeneration.calls.map((c) => c.category))].sort();
    for (const cat of liveCats) {
      const rows = liveGeneration.calls.filter((c) => c.category === cat);
      const ok = rows.filter((r) => !r.error);
      const ttfts = ok.map((r) => r.ttftMs).filter((v): v is number => v !== null);
      const avgTtft = ttfts.length ? Math.round(ttfts.reduce((s, x) => s + x, 0) / ttfts.length) : "null";
      const avgOut = ok.length ? (ok.reduce((s, r) => s + r.outputTokens, 0) / ok.length).toFixed(1) : "null";
      const acc = ok.length ? (ok.filter((r) => r.abstentionCorrect).length / ok.length).toFixed(4) : "null";
      lines.push(`| ${cat} | ${rows.length} | ${ok.length} | ${avgTtft} | ${avgOut} | ${acc} |`);
    }
    lines.push("");
    lines.push(`> ${liveGeneration.note}`);
  }
  lines.push("");

  // Limitations & latency
  lines.push("## 7. 检索本地延迟（retrievalLatencyMs）与局限性");
  lines.push("");
  lines.push(
    "各组本地离线检索耗时 p50/p95 记录在 `latest.json` 的 `offline.groups.<group>.retrievalLatencyMs`（含向量/BM25/RRF/本地图重排，不含在线 LLM 改写与重排网络往返，因此**不是端到端问答延迟，更不是 TTFT**）。为保证 `latest.md` 字节级确定性，本文件不写入每次运行会波动的毫秒耗时。"
  );
  lines.push("");
  lines.push("### 局限性（如实说明）");
  lines.push("");
  lines.push("1. **合成语料来源**：30 篇文档全部为评测专门编写的合成企业制度/技术文档（非生产数据）；其中 3 篇英文 PDF 由脚本生成 PDF 二进制后经仓库真实 `parseDocument`（pdfjs-dist）解析切片，其余为 Markdown 风格文本块。英文 PDF 因 PDF Type1 Helvetica 字体仅支持 WinAnsi/Latin 而使用英文编写。");
  lines.push("2. **标注粒度**：GT 为人工编写的支撑 chunk 集合（部分问题有 2 个 GT），同一事实在其他改写段落出现但未被列入 GT 时会被计为未命中，可能低估真实可用性。");
  lines.push("3. **改写与重排的离线复现**：`hybrid_rewrite`/`hybrid_rerank`/`graph_*` 使用真实 LLM 一次性生成并提交的 JSON 回放（fixture 的 `orderedIndices` 录制于 P1-6b 之前的逗号分隔提示词，本次未重录），离线运行零网络；不同 LLM 或新查询需要重新录制 fixture。重排映射与 `reranker.ts` 的 `applyRerankIndices` 完全一致：有效索引去重排序在前，LLM 未列出的候选按原相对顺序补尾至 topK，候选不足 topK 时保留原序切片。");
  lines.push("4. **GraphRAG 回放方式**：离线使用仓库真实 `extractEntities`/`extractRelations`（正则离线实体抽取）+ `indexDocGraph` 建图、`graphRankChunks` 重排。线上 `answer-pipeline.ts` 也是只对已截断的 topK 结果重排，因此不扩展召回候选池。");
  lines.push("5. **Abstention 规则**：离线 abstention 用 query 向量与 top-1 返回 chunk 向量的余弦相似度阈值（仅在 dev split 上选阈值，在 test split 上报告），与真实 LLM 拒答行为不同；真实 LLM 拒答表现单独由 `liveGeneration` 测量。");
  lines.push("6. **向量来源**：E5 向量为开源预训练 `intfloat/multilingual-e5-base`（768 维）经本地 ONNX 推理生成，非 OpenAI 云端 API 向量；`passage: `/`query: ` 前缀已按 E5 模型要求添加。");
  lines.push("");

  // Formula notes verbatim
  lines.push("### 指标公式（与代码 `evals/lib/metrics.ts` 一致）");
  lines.push("");
  for (const [k, v] of Object.entries(offline.formulaNotes)) {
    lines.push(`- **${k}**: ${v}`);
  }
  lines.push("");
  return lines.join("\n");
}
