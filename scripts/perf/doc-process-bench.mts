// 文档处理单作业耗时基线（#6）：demo 模式、内存队列之外直接调用
// processDocInQueue，测一个 doc-process 作业从 queued 到 ready+索引完成的
// 墙钟时间。不连数据库（DATABASE_URL 置空），不调外部 LLM（本地 embedding）。
//
//   npx tsx scripts/perf/doc-process-bench.mts [--runs 5] [--kb 120]
//
// 输出每次耗时与中位数；--kb 为正文字符数（千字符）。
import { performance } from "node:perf_hooks";
import { addDocument, createKb, processDocInQueue } from "@/lib/kb/store";

process.env.DATABASE_URL = "";

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  const v = i > 0 ? parseInt(process.argv[i + 1], 10) : NaN;
  return Number.isFinite(v) && v > 0 ? v : def;
}

const runs = arg("runs", 5);
const chars = arg("kb", 120) * 1000;

const para =
  "KnowledgeAI 是一款面向中小团队的企业级知识平台，核心流程为上传文档、自动切片、建立向量与关键词索引，" +
  "再基于混合检索与重排序进行可溯源的智能问答。系统支持多租户隔离、细粒度文档权限、流式输出与引用溯源，" +
  "并通过后台队列处理解析、切片和向量化。团队可以按知识库协作，管理员可以配置模型、限流与审计策略。";
const content = Array.from({ length: Math.ceil(chars / para.length) }, () => para).join("\n\n");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const samples: number[] = [];

for (let i = -1; i < runs; i++) {
  const kbId = createKb({ name: `perf-doc-${i}`, desc: "" }, "usr_perf").id;
  const doc = addDocument({ kbId, name: `perf-${i}.md`, size: content.length, content, skipEnqueue: true });
  await sleep(300);
  const t0 = performance.now();
  await processDocInQueue(doc.id);
  const ms = performance.now() - t0;
  if (i >= 0) samples.push(ms);
  // 让 fire-and-forget 的图谱抽取落定，避免串到下一轮
  await sleep(1500);
}

samples.sort((a, b) => a - b);
const med = samples[Math.floor(samples.length / 2)];
console.log(JSON.stringify({ chars, runs, samplesMs: samples.map((x) => Math.round(x)), medianMs: Math.round(med) }));
process.exit(0);
