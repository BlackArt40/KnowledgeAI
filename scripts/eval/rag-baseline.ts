#!/usr/bin/env node
// ---------------------------------------------------------------------------
// RAG 质量离线基线（hit-rate / recall@k / 引用准确率 / 未命中清单）
//
// 用法：
//   pnpm test:rag-eval
//   pnpm test:rag-eval --top-k 5 --json scripts/eval/.report/rag-baseline.json
//
// 设计约束：
//   - 语料来自仓库现有两份演示数据：prisma/seed-kbs.ts（9 篇）与
//     src/lib/kb/seed-data.ts（4 篇有正文），共 13 篇；切块 / Embedding /
//     召回全部走生产代码（src/lib/rag 的 indexer、retriever、generator），
//     不另写一套“评估专用”检索逻辑，也不改动检索与切片实现；
//   - 默认强制离线：内存向量库 + 本地哈希 Embedding + 关闭 query rewrite /
//     rerank，因此无 OPENAI_API_KEY 也能跑，结果确定、零外部费用；
//     加 --with-llm 才会沿用当前环境里的 LLM 配置（结果会随模型变化）；
//   - 进程内内存 KB，不读写 PostgreSQL / Redis / S3；
//   - 退出码 0 = 达到门禁，1 = 低于门禁或链路烟雾失败，2 = 评估集/参数错误，
//     可直接作为 CI 步骤。
//
// 指标口径：
//   hit-rate        = 至少命中 1 条期望证据的样本数 / 样本数
//   recall@k        = 每条样本命中的期望证据数 / 该样本期望证据数，再对样本取平均
//                     （Agent 链路按模板章节各取 topK 后合并去重再算）
//   引用准确率      = 命中期望证据的引用条数 / 返回引用总条数（micro precision）
//                     KB 问答的引用来自 generate() 的 citations；Agent 链路的
//                     引用与 orchestrator buildCitations 同构（每章节 top3 去重）
//   未命中清单      = 每条未命中的期望证据 + 该样本实际召回/引用的文档切片
// ---------------------------------------------------------------------------

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SEED_KBS } from "../../prisma/seed-kbs";
import { SEED_DOCS as DEMO_SEED_DOCS } from "../../src/lib/kb/seed-data";
import { AGENT_CASES, KB_QA_CASES, type EvidenceSpec } from "./rag-baseline.dataset";
import type { KbDocument, KbSettings } from "../../src/lib/kb/types";
import type { TemplateId } from "../../packages/shared/src/agent/templates";
import type { AgentTask } from "../../packages/shared/src/agent/types";

// ── CLI ──────────────────────────────────────────────────────────────────

interface CliOptions {
  topK: number;
  json: string | null;
  withLlm: boolean;
  verbose: boolean;
  help: boolean;
  minHitRate: number;
  minRecall: number;
  minCitationAccuracy: number;
}

/** 门禁默认值来自 2026-12-16 离线基线实测（hit/recall 100%，引用准确率 ~35%），
 *  留出回归余量；可用命令行参数覆盖。 */
const DEFAULT_GATES = {
  hitRate: 0.9,
  recall: 0.85,
  citationAccuracy: 0.3,
};

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    topK: 5,
    json: null,
    withLlm: false,
    verbose: false,
    help: false,
    minHitRate: DEFAULT_GATES.hitRate,
    minRecall: DEFAULT_GATES.recall,
    minCitationAccuracy: DEFAULT_GATES.citationAccuracy,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => argv[++i] ?? "";
    switch (arg) {
      case "--top-k":
        opts.topK = positiveInt(next(), "--top-k");
        break;
      case "--json":
        opts.json = next();
        break;
      case "--with-llm":
        opts.withLlm = true;
        break;
      case "--verbose":
        opts.verbose = true;
        break;
      case "--min-hit-rate":
        opts.minHitRate = ratio(next(), "--min-hit-rate");
        break;
      case "--min-recall":
        opts.minRecall = ratio(next(), "--min-recall");
        break;
      case "--min-citation-accuracy":
        opts.minCitationAccuracy = ratio(next(), "--min-citation-accuracy");
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`未知参数 ${arg}（用 --help 查看用法）`);
        throw new Error(`多余的位置参数 ${arg}`);
    }
  }
  return opts;
}

function positiveInt(raw: string, flag: string): number {
  const v = Number(raw);
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${flag} 需要正整数，收到 "${raw}"`);
  return v;
}

function ratio(raw: string, flag: string): number {
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(`${flag} 需要 0-1 之间的数，收到 "${raw}"`);
  return v;
}

function helpText(): string {
  return [
    "RAG 质量离线基线",
    "",
    "用法: pnpm test:rag-eval [选项]",
    "",
    "选项:",
    "  --top-k <n>                  召回条数，默认 5",
    "  --json <path>                额外输出机器可读 JSON（CI artifact）",
    "  --min-hit-rate <0-1>         hit-rate 门禁，默认 " + DEFAULT_GATES.hitRate,
    "  --min-recall <0-1>           recall@k 门禁，默认 " + DEFAULT_GATES.recall,
    "  --min-citation-accuracy <0-1> 引用准确率门禁，默认 " + DEFAULT_GATES.citationAccuracy,
    "  --with-llm                   沿用当前环境 LLM（默认强制离线本地回退）",
    "  --verbose                    保留应用日志（默认静默）",
    "  -h, --help                   显示帮助",
  ].join("\n");
}

// ── 评估数据类型 ─────────────────────────────────────────────────────────

interface RetrievedRef {
  docId: string;
  docName: string;
  chunkIndex: number;
  text: string;
  score: number;
}

interface ExpectedResult extends EvidenceSpec {
  matched: boolean;
  /** 首次命中的切片位置（docName#chunkIndex），未命中为 null。 */
  matchedAt: string | null;
}

interface RefResult {
  docName: string;
  chunkIndex: number;
  score: number;
  /** 该引用命中的期望证据下标（可多条）。 */
  matchedEvidence: number[];
}

interface CaseResult {
  id: string;
  chain: "kb-qa" | "agent-retrieval";
  input: string;
  expected: ExpectedResult[];
  hit: boolean;
  recall: number;
  retrieved: RefResult[];
  citations: RefResult[];
  citationAccuracy: number;
  /** 仅 KB 问答：抽取式 / LLM 生成的答案（JSON 里可追溯）。 */
  answer?: string;
}

interface Summary {
  cases: number;
  expectedEvidence: number;
  matchedEvidence: number;
  hitRate: number;
  recallAtK: number;
  citations: number;
  matchedCitations: number;
  citationAccuracy: number;
}

interface Report {
  generatedAt: string;
  mode: string;
  config: { topK: number };
  corpus: { docs: number; chunks: number; kbs: number };
  samples: { kbQa: number; agent: number; total: number };
  summary: { kbQa: Summary; agent: Summary; overall: Summary };
  agentChainSmoke: AgentSmokeResult;
  gates: {
    minHitRate: number;
    minRecall: number;
    minCitationAccuracy: number;
    failures: string[];
    passed: boolean;
  };
  cases: CaseResult[];
}

interface AgentSmokeResult {
  ok: boolean;
  status: string;
  citations: number;
  internalCbCitations: number;
  reportChars: number;
  error?: string;
}

// ── 证据匹配 ─────────────────────────────────────────────────────────────

/** 统一大小写、空白与中英文标点，避免“：”/“:”、“，”/“,”造成假阴性。 */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u3000\s]+/g, " ")
    .replace(/[，。；：、！？,.;:!?"'“”‘’（）()【】\[\]<>《》]/g, "")
    .trim();
}

function matchesEvidence(
  ref: { docName: string; text: string },
  ev: EvidenceSpec
): boolean {
  if (ref.docName !== ev.doc) return false;
  if (!ev.contains) return true;
  return normalize(ref.text).includes(normalize(ev.contains));
}

/** 对一条引用判定它命中了哪些期望证据。 */
function citationMatches(
  citation: { docId: string; docName: string; chunkIndex: number; text?: string },
  retrieved: RetrievedRef[],
  expected: EvidenceSpec[]
): number[] {
  const source = retrieved.find(
    (r) => r.docId === citation.docId && r.chunkIndex === citation.chunkIndex
  );
  const ref = {
    docName: source?.docName ?? citation.docName,
    text: source?.text ?? citation.text ?? "",
  };
  return expected.flatMap((ev, i) => (matchesEvidence(ref, ev) ? [i] : []));
}

// ── 语料与索引 ───────────────────────────────────────────────────────────

const EVAL_KB_ID = "kb_rag_eval_baseline";
const EVAL_DOC_PREFIX = "eval_doc_";

interface CorpusDoc {
  doc: KbDocument;
  kbName: string;
  chunks: string[];
}

function typeFromName(name: string): KbDocument["type"] {
  const n = name.toLowerCase();
  if (n.endsWith(".md") || n.endsWith(".markdown")) return "markdown";
  if (n.endsWith(".pdf")) return "pdf";
  if (/\.(docx?|pptx?)$/.test(n)) return "word";
  if (n.endsWith(".txt")) return "text";
  return "other";
}

async function buildCorpus(settings: KbSettings): Promise<CorpusDoc[]> {
  const { indexDocument } = await import("../../src/lib/rag/indexer");
  const { chunkText } = await import("../../src/lib/rag/chunker");

  // 两份现有演示语料合并：prisma/seed-kbs.ts（落库种子）+ src/lib/kb/seed-data.ts
  // （内存 demo）。后者的 v3 产品文档 / 鉴权接口说明 / K8s 部署手册与前者主题
  // 重叠但答案不同，天然构成干扰项，避免 topK 评估在过小的语料上饱和。
  const sources: { kbName: string; name: string; content: string }[] = [
    ...SEED_KBS.flatMap((kb) =>
      kb.docs.map((d) => ({ kbName: kb.name, name: d.name, content: d.content }))
    ),
    ...DEMO_SEED_DOCS.flatMap((d) =>
      d.status === "ready" && d.content
        ? [{ kbName: d.kbName, name: d.name, content: d.content }]
        : []
    ),
  ];

  const seen = new Set<string>();
  const corpus: CorpusDoc[] = [];
  for (const [i, source] of sources.entries()) {
    if (seen.has(source.name)) throw new Error(`语料文档重名：${source.name}`);
    seen.add(source.name);
    const doc: KbDocument = {
      id: `${EVAL_DOC_PREFIX}${i}`,
      kbId: EVAL_KB_ID,
      name: source.name,
      type: typeFromName(source.name),
      size: Buffer.byteLength(source.content, "utf8"),
      status: "ready",
      progress: 100,
      chunks: 0,
      content: source.content,
      uploadedAt: 0,
    };
    const result = await indexDocument(doc, settings);
    if (!result.vectorIndexed) {
      throw new Error(`文档 ${doc.name} 的向量索引未写入（dim=0 或跨空间），基线不可信`);
    }
    doc.chunks = result.chunks;
    // 用生产 chunkText 复算切片，仅用于校验证据锚点是否跨切片边界。
    corpus.push({
      doc,
      kbName: source.kbName,
      chunks: chunkText(source.content, settings.chunkSize, settings.chunkOverlap),
    });
  }
  return corpus;
}

/** 证据必须是某篇文档某个切片里的连续片段，否则评估集本身失真。 */
function validateDataset(corpus: CorpusDoc[]): void {
  const byName = new Map(corpus.map((c) => [c.doc.name, c]));
  const errors: string[] = [];
  const cases = [...KB_QA_CASES, ...AGENT_CASES];
  for (const c of cases) {
    for (const ev of c.expected) {
      const entry = byName.get(ev.doc);
      if (!entry) {
        errors.push(`${c.id}: 未知文档「${ev.doc}」`);
        continue;
      }
      if (ev.contains && !entry.chunks.some((chunk) => normalize(chunk).includes(normalize(ev.contains!)))) {
        errors.push(
          `${c.id}: 证据「${ev.contains}」不在 ${ev.doc} 的任何切片中（可能跨切片边界，请缩短片段）`
        );
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`评估集校验失败：\n- ${errors.join("\n- ")}`);
  }
}

// ── 两条链路的执行 ───────────────────────────────────────────────────────

function toRefs(chunks: RetrievedRef[]): RefResult[] {
  return chunks.map((c) => ({
    docName: c.docName,
    chunkIndex: c.chunkIndex,
    score: Number(c.score.toFixed(6)),
    matchedEvidence: [],
  }));
}

async function evalKbQa(topK: number): Promise<CaseResult[]> {
  const { retrieve } = await import("../../src/lib/rag/retriever");
  const { generate } = await import("../../src/lib/rag/generator");
  const results: CaseResult[] = [];

  for (const c of KB_QA_CASES) {
    const chunks = (await retrieve(EVAL_KB_ID, c.query, topK)) as RetrievedRef[];
    const expected: ExpectedResult[] = c.expected.map((ev) => {
      const hit = chunks.find((chunk) => matchesEvidence(chunk, ev));
      return {
        ...ev,
        matched: !!hit,
        matchedAt: hit ? `${hit.docName}#${hit.chunkIndex}` : null,
      };
    });

    // 与 /api/chat 同一条生成链路：无 LLM 时 generate() 走抽取式并产出 citations。
    const generated = generate(c.query, chunks);
    const citations = generated.citations.map((cit) => {
      const source = chunks.find(
        (r) => r.docId === cit.docId && r.chunkIndex === cit.chunkIndex
      );
      return {
        docId: cit.docId,
        docName: cit.docName,
        chunkIndex: cit.chunkIndex,
        text: source?.text ?? cit.snippet,
        score: source?.score ?? 0,
      };
    });
    const citationRefs: RefResult[] = citations.map((cit) => ({
      docName: cit.docName,
      chunkIndex: cit.chunkIndex,
      score: Number(cit.score.toFixed(6)),
      matchedEvidence: citationMatches(cit, chunks, c.expected),
    }));

    const retrievedRefs = toRefs(chunks);
    for (const ref of retrievedRefs) {
      const source = chunks.find((r) => r.docName === ref.docName && r.chunkIndex === ref.chunkIndex);
      if (source) ref.matchedEvidence = c.expected.flatMap((ev, i) => (matchesEvidence(source, ev) ? [i] : []));
    }

    const matchedExpected = expected.filter((e) => e.matched).length;
    const matchedCitations = citationRefs.filter((r) => r.matchedEvidence.length > 0).length;
    results.push({
      id: c.id,
      chain: "kb-qa",
      input: c.query,
      expected,
      hit: matchedExpected > 0,
      recall: matchedExpected / expected.length,
      retrieved: retrievedRefs,
      citations: citationRefs,
      citationAccuracy: citationRefs.length > 0 ? matchedCitations / citationRefs.length : 0,
      answer: generated.text,
    });
  }
  return results;
}

/** 与 orchestrator.gatherSources + buildCitations 的内部 KB 部分同构：
 *  每个章节用 `${topic} ${section.title}` 检索；引用取每节前 3 条并按
 *  docId:chunkIndex 去重（外部来源不参与本基线）。 */
async function evalAgent(topK: number): Promise<CaseResult[]> {
  const { retrieve } = await import("../../src/lib/rag/retriever");
  const { getTemplate } = await import("../../packages/shared/src/agent/templates");
  const results: CaseResult[] = [];

  for (const c of AGENT_CASES) {
    const tpl = getTemplate(c.template as TemplateId);
    const queries = tpl.sections.map((s) => `${c.topic} ${s.title}`);
    const perSection = tpl.parallelSearch
      ? await Promise.all(queries.map((q) => retrieve(EVAL_KB_ID, q, topK)))
      : await (async () => {
          const out: RetrievedRef[][] = [];
          for (const q of queries) out.push((await retrieve(EVAL_KB_ID, q, topK)) as RetrievedRef[]);
          return out;
        })();

    const seen = new Set<string>();
    const citeChunks: RetrievedRef[] = [];
    for (const chunks of perSection) {
      for (const chunk of (chunks as RetrievedRef[]).slice(0, 3)) {
        const key = `${chunk.docId}:${chunk.chunkIndex}`;
        if (seen.has(key)) continue;
        seen.add(key);
        citeChunks.push(chunk);
      }
    }

    const pool = (perSection as RetrievedRef[][]).flatMap((chunks) => chunks);
    const expected: ExpectedResult[] = c.expected.map((ev) => {
      const hit = pool.find((chunk) => matchesEvidence(chunk, ev));
      return {
        ...ev,
        matched: !!hit,
        matchedAt: hit ? `${hit.docName}#${hit.chunkIndex}` : null,
      };
    });

    const citations: RefResult[] = citeChunks.map((chunk) => ({
      docName: chunk.docName,
      chunkIndex: chunk.chunkIndex,
      score: Number(chunk.score.toFixed(6)),
      matchedEvidence: c.expected.flatMap((ev, i) => (matchesEvidence(chunk, ev) ? [i] : [])),
    }));

    const retrievedRefs = toRefs(pool);
    for (const ref of retrievedRefs) {
      const source = pool.find((r) => r.docName === ref.docName && r.chunkIndex === ref.chunkIndex);
      if (source) ref.matchedEvidence = c.expected.flatMap((ev, i) => (matchesEvidence(source, ev) ? [i] : []));
    }

    const matchedExpected = expected.filter((e) => e.matched).length;
    const matchedCitations = citations.filter((r) => r.matchedEvidence.length > 0).length;
    results.push({
      id: c.id,
      chain: "agent-retrieval",
      input: c.topic,
      expected,
      hit: matchedExpected > 0,
      recall: matchedExpected / expected.length,
      retrieved: retrievedRefs,
      citations,
      citationAccuracy: citations.length > 0 ? matchedCitations / citations.length : 0,
    });
  }
  return results;
}

// ── Agent 端到端烟雾（走真实 runTask，验证索引与编排接线） ──────────────

async function runAgentChainSmoke(blockExternal: boolean): Promise<AgentSmokeResult> {
  const realFetch = globalThis.fetch;
  // 离线评估不访问外网：外部检索会走 demo 回退（ArXiv 请求立即失败）。
  // --with-llm 时保留网络，否则会把用户配置的 LLM 端点也一起挡掉。
  if (blockExternal) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)) {
        throw new Error("offline eval: external network disabled");
      }
      return realFetch(input, init);
    }) as typeof fetch;
  }

  try {
    const { runTask } = await import("../../src/lib/agent/orchestrator");
    const now = Date.now();
    const task: AgentTask = {
      id: "agent_eval_smoke",
      topic: "KnowledgeAI 部署与回滚",
      kbId: EVAL_KB_ID,
      kbName: "RAG 评估基线",
      workspaceId: "ws_default",
      outputFormat: "report",
      agents: ["planner", "searcher", "analyzer", "writer"],
      maxSteps: 8,
      status: "queued",
      steps: [],
      citations: [],
      outline: [],
      createdAt: now,
      updatedAt: now,
      template: "default",
    };
    await runTask(task, async () => {});
    const docNames = new Set([
      ...SEED_KBS.flatMap((kb) => kb.docs.map((d) => d.name)),
      ...DEMO_SEED_DOCS.map((d) => d.name),
    ]);
    const internal = task.citations.filter((c) => docNames.has(c.title));
    return {
      ok: task.status === "done" && internal.length > 0,
      status: task.status,
      citations: task.citations.length,
      internalCbCitations: internal.length,
      reportChars: task.report?.length ?? 0,
      ...(task.status === "failed" ? { error: "runTask 执行失败" } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      citations: 0,
      internalCbCitations: 0,
      reportChars: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ── 汇总与输出 ───────────────────────────────────────────────────────────

function summarize(results: CaseResult[]): Summary {
  const citations = results.flatMap((r) => r.citations);
  const matchedCitations = citations.filter((c) => c.matchedEvidence.length > 0).length;
  const expectedEvidence = results.reduce((n, r) => n + r.expected.length, 0);
  const matchedEvidence = results.reduce(
    (n, r) => n + r.expected.filter((e) => e.matched).length,
    0
  );
  return {
    cases: results.length,
    expectedEvidence,
    matchedEvidence,
    hitRate: results.length > 0 ? results.filter((r) => r.hit).length / results.length : 0,
    recallAtK: results.length > 0 ? results.reduce((n, r) => n + r.recall, 0) / results.length : 0,
    citations: citations.length,
    matchedCitations,
    citationAccuracy: citations.length > 0 ? matchedCitations / citations.length : 0,
  };
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

/** 终端表格对齐：CJK 字符按 2 列计算。 */
function visualWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch)
      ? 2
      : 1;
  }
  return w;
}

function pad(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visualWidth(s)));
}

function printSummary(report: Report): void {
  const { summary, corpus, samples, gates } = report;
  const line = (label: string, s: Summary) =>
    `  ${pad(label, 14)}${pad(String(s.cases), 6)}${pad(pct(s.hitRate), 10)}${pad(pct(s.recallAtK), 11)}${pct(s.citationAccuracy)}`;
  console.log("");
  console.log("=== RAG 质量基线（离线评估）===");
  console.log(`模式: ${report.mode}`);
  console.log(
    `语料: ${corpus.kbs} 个知识库 / ${corpus.docs} 篇文档 / ${corpus.chunks} 个切片（prisma/seed-kbs.ts + src/lib/kb/seed-data.ts）`
  );
  console.log(
    `样本: ${samples.kbQa} 条 KB 问答 + ${samples.agent} 条 Agent 检索 = ${samples.total} 条；topK=${report.config.topK}`
  );
  console.log("");
  console.log(`  ${pad("链路", 12)}${pad("样本", 6)}${pad("hit-rate", 10)}${pad("recall@k", 11)}引用准确率`);
  console.log(line("KB 问答", summary.kbQa));
  console.log(line("Agent 检索", summary.agent));
  console.log(line("整体", summary.overall));
  console.log("");
  console.log(
    `Agent 端到端烟雾: ${report.agentChainSmoke.ok ? "PASS" : "FAIL"}（status=${report.agentChainSmoke.status}, ` +
      `citations=${report.agentChainSmoke.citations}, 内部 KB 引用=${report.agentChainSmoke.internalCbCitations}, ` +
      `报告 ${report.agentChainSmoke.reportChars} 字）`
  );
  console.log("");
  const mark = (ok: boolean) => (ok ? "PASS" : "FAIL");
  console.log(
    `门禁: hit-rate ≥ ${gates.minHitRate} [${mark(summary.overall.hitRate >= gates.minHitRate)}]  ` +
      `recall@k ≥ ${gates.minRecall} [${mark(summary.overall.recallAtK >= gates.minRecall)}]  ` +
      `引用准确率 ≥ ${gates.minCitationAccuracy} [${mark(summary.overall.citationAccuracy >= gates.minCitationAccuracy)}]`
  );
  if (gates.passed) {
    console.log("结论: 基线达标。");
  } else {
    console.log("结论: 未达标，见下方未命中清单 / gates.failures。");
  }

  // 未命中清单：只列期望证据层面的 miss，附该样本实际召回。
  const misses = report.cases.flatMap((c) =>
    c.expected
      .map((e, idx) => ({ caseId: c.id, idx, e }))
      .filter(({ e }) => !e.matched)
      .map(({ caseId, idx, e }) => ({ caseId, idx, e, c }))
  );
  console.log("");
  console.log(`未命中清单（${misses.length} 条）`);
  if (misses.length === 0) {
    console.log("  （无）");
  } else {
    for (const m of misses) {
      console.log(
        `  - [${m.caseId}] 期望 #${m.idx + 1}: ${m.e.doc}` +
          (m.e.contains ? ` :: "${m.e.contains}"` : "（任意切片）")
      );
      const top = m.c.retrieved
        .slice(0, report.config.topK)
        .map((r) => `${r.docName}#${r.chunkIndex}`)
        .join(", ");
      console.log(`      实际召回: ${top || "（空）"}`);
    }
  }

  // 引用噪声：返回了引用但不指向任何期望证据，帮助定位 precision 问题。
  const noisy = report.cases.flatMap((c) =>
    c.citations
      .filter((cit) => cit.matchedEvidence.length === 0)
      .map((cit) => ({ caseId: c.id, cit }))
  );
  console.log("");
  console.log(`引用噪声（${noisy.length} 条，展示前 10 条）`);
  if (noisy.length === 0) {
    console.log("  （无）");
  } else {
    for (const n of noisy.slice(0, 10)) {
      console.log(`  - [${n.caseId}] ${n.cit.docName}#${n.cit.chunkIndex}（未命中任何期望证据）`);
    }
    if (noisy.length > 10) console.log(`  … 其余 ${noisy.length - 10} 条见 JSON 输出`);
  }
  console.log("");
}

// ── main ─────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(helpText());
    return 0;
  }

  // 评估隔离：只使用进程内存储与本地 Embedding，绝不触碰外部服务。
  process.env.VECTOR_STORE = "memory";
  process.env.PARENT_CHILD_CHUNKING = "false";
  process.env.QUERY_REWRITE_ENABLED = "false";
  process.env.RERANK_ENABLED = "false";
  process.env.DATABASE_URL = "";
  // 评估不涉及鉴权；给一个本地值，避免 kb/store 引入 secrets 时打印降级告警。
  process.env.AUTH_SECRET ||= "rag-eval-local-only-secret-32ch";
  if (!opts.verbose) process.env.LOG_LEVEL = "silent";
  if (!opts.withLlm) {
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.CHAT_MODEL;
    delete process.env.EMBEDDING_MODEL;
  }

  // 独立空 KB store，避免演示种子数据混入语料。
  const { createEmptyKbStore } = await import("../../src/lib/db/store-factories");
  const g = globalThis as unknown as {
    __KAI_KB_STORE__?: ReturnType<typeof createEmptyKbStore>;
  };
  g.__KAI_KB_STORE__ = { ...createEmptyKbStore(), seeded: true };

  const { createKb } = await import("../../src/lib/kb/store");
  const kb = createKb(
    { name: "RAG 评估基线", desc: "scripts/eval 离线评估专用，不落库" },
    "usr_owner"
  );

  const corpus = await buildCorpus(kb.settings);
  validateDataset(corpus);

  const kbResults = await evalKbQa(opts.topK);
  const agentResults = await evalAgent(opts.topK);
  const agentChainSmoke = await runAgentChainSmoke(!opts.withLlm);

  const kbQa = summarize(kbResults);
  const agent = summarize(agentResults);
  const overall = summarize([...kbResults, ...agentResults]);

  const failures: string[] = [];
  if (overall.hitRate < opts.minHitRate) {
    failures.push(`hit-rate ${pct(overall.hitRate)} < ${opts.minHitRate}`);
  }
  if (overall.recallAtK < opts.minRecall) {
    failures.push(`recall@${opts.topK} ${pct(overall.recallAtK)} < ${opts.minRecall}`);
  }
  if (overall.citationAccuracy < opts.minCitationAccuracy) {
    failures.push(`引用准确率 ${pct(overall.citationAccuracy)} < ${opts.minCitationAccuracy}`);
  }
  if (!agentChainSmoke.ok) {
    failures.push(`Agent 端到端链路烟雾失败（${agentChainSmoke.error ?? agentChainSmoke.status}）`);
  }

  const report: Report = {
    generatedAt: new Date().toISOString(),
    mode: opts.withLlm ? "with-llm（结果随当前环境模型变化）" : "offline-local（内存向量 + BM25，本地哈希 Embedding）",
    config: { topK: opts.topK },
    corpus: {
      docs: corpus.length,
      chunks: corpus.reduce((n, d) => n + d.chunks.length, 0),
      kbs: new Set(corpus.map((d) => d.kbName)).size,
    },
    samples: { kbQa: kbResults.length, agent: agentResults.length, total: kbResults.length + agentResults.length },
    summary: { kbQa, agent, overall },
    agentChainSmoke,
    gates: {
      minHitRate: opts.minHitRate,
      minRecall: opts.minRecall,
      minCitationAccuracy: opts.minCitationAccuracy,
      failures,
      passed: failures.length === 0,
    },
    cases: [...kbResults, ...agentResults],
  };

  printSummary(report);

  if (opts.json) {
    const out = resolve(process.cwd(), opts.json);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`JSON 报告已写入 ${out}`);
  }

  return failures.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`评估失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
