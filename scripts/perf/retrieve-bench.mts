// 检索链路基线（#1）：端到端调用 retrieve()（query rewrite → 多查询 embedding
// → 混合检索 → rerank），记录墙钟时间与发往模型服务的 HTTP 请求数。
// 需要 .env.local 里的 OPENAI_API_KEY（只读环境变量名，不打印任何值）。
// 不连数据库（DATABASE_URL 置空）。
//
//   npx tsx --env-file=.env.local scripts/perf/retrieve-bench.mts [--runs 5] [--q "问题"]
//   归因：分别加 QUERY_REWRITE_ENABLED=false / RERANK_ENABLED=false 跑一遍即可拆出两段 LLM 调用。
//
// 输出：每次 retrieve 耗时、中位数、LLM/embedding 请求数。
import { performance } from "node:perf_hooks";
import { addDocument, createKb, processDocInQueue } from "@/lib/kb/store";
import { retrieve } from "@/lib/rag/retriever";

process.env.DATABASE_URL = "";

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  const v = i > 0 ? parseInt(process.argv[i + 1], 10) : NaN;
  return Number.isFinite(v) && v > 0 ? v : def;
}

const runs = arg("runs", 5);
if (!process.env.OPENAI_API_KEY) {
  console.log(JSON.stringify({ skipped: "OPENAI_API_KEY 未配置，检索链路处于演示模式（rewrite/rerank 不发请求）" }));
  process.exit(0);
}

// 统计发往模型服务的请求数（按 URL 是否匹配 baseUrl 判断，不记录 URL 本身）
const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
let llmRequests = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith(base)) llmRequests += 1;
  return realFetch(input, init);
}) as typeof fetch;

const para =
  "KnowledgeAI 是一款面向中小团队的企业级知识平台，核心流程为上传文档、自动切片、建立向量与关键词索引，" +
  "再基于混合检索与重排序进行可溯源的智能问答。系统支持多租户隔离、细粒度文档权限、流式输出与引用溯源，" +
  "并通过后台队列处理解析、切片和向量化。团队可以按知识库协作，管理员可以配置模型、限流与审计策略。";
const content = Array.from({ length: 40 }, () => para).join("\n\n");
const kbId = createKb({ name: "perf-retrieve", desc: "" }, "usr_perf").id;
const doc = addDocument({ kbId, name: "perf-retrieve.md", size: content.length, content, skipEnqueue: true });
await processDocInQueue(doc.id);

const qi = process.argv.indexOf("--q");
const query = qi > 0 && process.argv[qi + 1] ? process.argv[qi + 1] : "知识库的文档是怎么被切片和向量化的？";
const samples: { ms: number; requests: number; top: number }[] = [];

for (let i = -1; i < runs; i++) {
  await new Promise((r) => setTimeout(r, 500));
  const before = llmRequests;
  const t0 = performance.now();
  const out = await retrieve(kbId, query, 5);
  const rec = { ms: Math.round(performance.now() - t0), requests: llmRequests - before, top: out.length };
  if (i >= 0) samples.push(rec);
}

const sorted = [...samples].map((s) => s.ms).sort((a, b) => a - b);
console.log(
  JSON.stringify({
    chatModel: process.env.CHAT_MODEL || "gpt-4o-mini",
    embeddingModel: process.env.EMBEDDING_MODEL || "text-embedding-3-small",
    runs,
    queryRewrite: process.env.QUERY_REWRITE_ENABLED !== "false",
    rerank: process.env.RERANK_ENABLED !== "false",
    samples: samples.map((s) => `${s.ms}ms/${s.requests}req`),
    medianMs: sorted[Math.floor(sorted.length / 2)],
    minMs: sorted[0],
  })
);
process.exit(0);
