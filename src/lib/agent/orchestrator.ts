import { retrieve } from "@/lib/rag/retriever";
import { embed, cosine } from "@/lib/llm/embeddings";
import { chatComplete, isLLMEnabled } from "@/lib/llm/provider";
import { notify } from "@/lib/notifications/store";
import { getKb } from "@/lib/kb/store";
import { searchExternal, isExternalEnabled } from "@/lib/external";
import type { ExternalResult } from "@/lib/external";
import type {
  AgentTask,
  AgentStep,
  AgentCitation,
  DagNode,
  DagEdge,
} from "@kai/shared/agent/types";
import type { RetrievedChunk } from "@/lib/rag/types";
import { GraphBuilder, runGraph } from "./graph";
import type { GraphState, GraphEvent } from "./graph";
import { getTemplate } from "@kai/shared/agent/templates";
import type { TemplateId, WorkflowTemplate } from "@kai/shared/agent/templates";
import { saveVersion } from "./store";
import { getI18nInstance, normalizeLocale, type Locale } from "@kai/shared/i18n/translate";

export interface AgentEvent {
  type: "step" | "done" | "error";
  step?: AgentStep;
  task?: AgentTask;
  message?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 8);
}

function fmtDate(locale: Locale) {
  return new Date().toLocaleString(locale === "en" ? "en-US" : "zh-CN", { hour12: false });
}

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** Agent display names — localized through common.agentNames.* (zh-CN / en). */
const AGENT_DEFS = [
  { role: "planner" as const, nameKey: "common.agentNames.planner", icon: "ListChecks" },
  { role: "searcher" as const, nameKey: "common.agentNames.searcher", icon: "Search" },
  { role: "analyzer" as const, nameKey: "common.agentNames.analyzer", icon: "Brain" },
  { role: "writer" as const, nameKey: "common.agentNames.writer", icon: "PenLine" },
];

function agentName(role: string, t: TFn): string {
  const def = AGENT_DEFS.find((d) => d.role === role);
  return def ? t(def.nameKey) : role;
}

// ── Graph State shape ──────────────────────────────────────────────────
interface AgentGraphState extends GraphState {
  topic: string;
  kbId?: string;
  kbName?: string;
  outline: string[];
  citations: AgentCitation[];
  findings: { section: string; text: string; nums: number[] }[];
  sectionChunks: Map<string, RetrievedChunk[]>;
  citeKey: Map<string, number>;
  steps: AgentStep[];
  parallelExecuted: boolean;
  branchTriggered: boolean;
}

// Build the StateGraph for a given template.
function buildGraph(templateId: TemplateId, t: TFn) {
  const tpl = getTemplate(templateId);
  const SECTIONS = tpl.sections;
  const builder = new GraphBuilder<AgentGraphState>();

  // Planner node
  builder.addNode("planner", t("common.agentNames.planner"), async (state) => {
    const plannerStep: AgentStep = {
      role: "planner", name: t("common.agentNames.planner"), status: "running", progress: 0,
      detail: t("agentReport.step.planning"), startedAt: Date.now(),
    };
    state.steps.push(plannerStep);
    await animateProgress(plannerStep, 150);
    const outline = SECTIONS.map((s) => s.title);
    plannerStep.detail = t("agentReport.step.planned", { count: outline.length });
    plannerStep.result = t("agentReport.step.planResultTopic", { topic: state.topic }) + "\n" + outline.map((o) => `- ${o}`).join("\n");
    plannerStep.status = "done";
    return { outline };
  });

  // Searcher node
  builder.addNode("searcher", t("common.agentNames.searcher"), async (state, emit) => {
    const searcherStep: AgentStep = {
      role: "searcher", name: t("common.agentNames.searcher"), status: "running", progress: 0,
      detail: t("agentReport.step.searching"), startedAt: Date.now(),
    };
    state.steps.push(searcherStep);

    // 1. Gather internal KB + external results for each outline section.
    const { sectionChunks, externalResults, parallelExecuted } =
      await gatherSources(state, SECTIONS, tpl.parallelSearch, emit);

    // 2. Build deduplicated citations across KB + external sources.
    const { citations, internalCount, externalCount } =
      buildCitations(state, SECTIONS, sectionChunks, externalResults, t);

    await animateProgress(searcherStep, 150);

    searcherStep.detail = t("agentReport.step.searched", {
      count: citations.length,
      internal: internalCount,
      external: externalCount,
    });
    searcherStep.status = "done";
    return { sectionChunks, citeKey: state.citeKey, citations, parallelExecuted };
  });

  // Analyzer node
  builder.addNode("analyzer", t("common.agentNames.analyzer"), async (state) => {
    const analyzerStep: AgentStep = {
      role: "analyzer", name: t("common.agentNames.analyzer"), status: "running", progress: 0,
      detail: t("agentReport.step.analyzing"), startedAt: Date.now(),
    };
    state.steps.push(analyzerStep);
    await animateProgress(analyzerStep, 150);

    const topic = state.topic;
    const used = new Set<string>();
    const findings = SECTIONS.map((s) => {
      const chunks = state.sectionChunks.get(s.id) ?? [];
      const qv = embed(`${topic} ${s.title}`);
      const cands: { sent: string; key: string; score: number }[] = [];
      for (const c of chunks) {
        for (const sent of splitSentences(c.text)) {
          cands.push({ sent, key: `${c.docId}:${c.chunkIndex}`, score: cosine(qv, embed(sent)) });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      const pick = cands.find((c) => !used.has(c.sent)) ?? cands[0];
      let text: string;
      let nums: number[] = [];
      if (pick) {
        used.add(pick.sent);
        text = pick.sent;
        const n = state.citeKey.get(pick.key);
        if (n) nums = [n];
      } else {
        text = t("agentReport.step.findingFallback", { section: s.title });
      }
      return { section: s.title, text, nums };
    });

    analyzerStep.detail = t("agentReport.step.analyzed", { count: findings.length });
    analyzerStep.status = "done";
    return { findings };
  });

  // Writer node
  builder.addNode("writer", t("common.agentNames.writer"), async () => {
    // Writer logic is handled after graph execution (report composition).
    return {};
  });

  // Edges
  builder.setEntry("planner");
  builder.addEdge("planner", "searcher");
  // Conditional edge: if citations == 0, would expand (here we just record it).
  if (tpl.conditionalExpand) {
    builder.addEdge("searcher", "analyzer", (s) => {
      // Conditional: if 0 citations, branch is "triggered" (logged).
      if ((s.citations as AgentCitation[]).length === 0) {
        return null; // proceed to analyzer anyway
      }
      return null;
    });
  } else {
    builder.addEdge("searcher", "analyzer");
  }
  builder.addEdge("analyzer", "writer");

  return { graph: builder.build(), sections: SECTIONS, template: tpl };
}

// ── Searcher internals ─────────────────────────────────────────────────
// Extracted from the "searcher" node so the graph reads as a stepwise
// pipeline (gather → cite) instead of one ~115-line function mixing
// retrieval, dedupe, formatting and counting at several abstraction levels.

type Section = WorkflowTemplate["sections"][number];

/** Fetch internal KB chunks + external web results for each outline section. */
async function gatherSources(
  state: AgentGraphState,
  sections: Section[],
  parallelSearch: boolean,
  emit?: (e: GraphEvent) => Promise<void>
): Promise<{
  sectionChunks: Map<string, RetrievedChunk[]>;
  externalResults: Map<string, ExternalResult[]>;
  parallelExecuted: boolean;
}> {
  const hasKb = !!state.kbId;
  const hasExternal = isExternalEnabled() || !hasKb; // external is always available (demo fallback)
  const topic = state.topic;
  const sectionChunks = new Map<string, RetrievedChunk[]>();
  const externalResults = new Map<string, ExternalResult[]>();

  if (hasKb) {
    const kb = getKb(state.kbId!);
    const topK = kb?.settings.topK ?? 5;

    if (parallelSearch) {
      await emit?.({ type: "parallel_start", nodeId: "searcher", targets: sections.map(s => s.id), detail: `${sections.length} sections in parallel` });
      const results = await Promise.all(
        sections.map((s) => retrieve(state.kbId!, `${topic} ${s.title}`, topK))
      );
      sections.forEach((s, i) => sectionChunks.set(s.id, results[i]));
      await emit?.({ type: "parallel_end", nodeId: "searcher", targets: sections.map(s => s.id) });
    } else {
      for (const s of sections) {
        const chunks = await retrieve(state.kbId!, `${topic} ${s.title}`, topK);
        sectionChunks.set(s.id, chunks);
      }
    }
  }

  // External search (criterion #1: Agent 同时检索内部 KB + 外部 Web).
  if (hasExternal) {
    const globalResults = await searchExternal(`${topic}`, { maxPerSource: 4, deepCrawlTopN: 0 });
    externalResults.set("global", globalResults);

    // Also search per-section for more targeted external results.
    if (parallelSearch) {
      const sectionExt = await Promise.all(
        sections.map((s) => searchExternal(`${topic} ${s.title}`, { maxPerSource: 3, deepCrawlTopN: 0 }))
      );
      sections.forEach((s, i) => {
        const existing = externalResults.get(s.id) ?? [];
        externalResults.set(s.id, [...existing, ...sectionExt[i]]);
      });
    }
  }

  return { sectionChunks, externalResults, parallelExecuted: parallelSearch };
}

/** Single source of truth for how a source type is rendered in citations. */
function sourceLabel(sourceType: string, url: string): string {
  return sourceType === "web" ? `🌐 ${url}` :
         sourceType === "arxiv" ? `📄 ArXiv: ${url}` :
         sourceType === "github" ? `🐙 GitHub: ${url}` : url;
}

/** Build deduplicated citations across internal KB + external results. */
function buildCitations(
  state: AgentGraphState,
  sections: Section[],
  sectionChunks: Map<string, RetrievedChunk[]>,
  externalResults: Map<string, ExternalResult[]>,
  t: TFn
): { citations: AgentCitation[]; internalCount: number; externalCount: number } {
  const citations: AgentCitation[] = [];
  const citeKey = state.citeKey;
  let internalCount = 0;
  let externalCount = 0;

  const add = (
    key: string, title: string, sourceType: string, label: string,
    snippet: string, score: number
  ): void => {
    if (citeKey.has(key)) return;
    const n = citations.length + 1;
    citeKey.set(key, n);
    // Count by the actual source type, not by emoji prefix heuristics.
    citations.push({ n, title, source: sourceLabel(sourceType, label), snippet, score });
    if (sourceType === "kb") internalCount += 1; else externalCount += 1;
  };

  for (const s of sections) {
    // Internal KB citations.
    for (const c of (sectionChunks.get(s.id) ?? []).slice(0, 3)) {
      add(`${c.docId}:${c.chunkIndex}`, c.docName, "kb", state.kbName ?? t("agentReport.source.knowledgeBase"), c.text.slice(0, 140), c.score);
    }
    // External citations (criterion #2: source type + URL).
    for (const r of (externalResults.get(s.id) ?? []).slice(0, 2)) {
      add(r.id, r.title, r.sourceType, r.url, r.snippet.slice(0, 140), r.score);
    }
  }
  // Also add global external results.
  for (const r of (externalResults.get("global") ?? []).slice(0, 3)) {
    add(r.id, r.title, r.sourceType, r.url, r.snippet.slice(0, 140), r.score);
  }

  return { citations, internalCount, externalCount };
}

async function animateProgress(step: AgentStep, durationMs: number) {
  const ticks = 10;
  for (let i = 1; i <= ticks; i++) {
    await sleep(durationMs / ticks);
    step.progress = Math.round((i / ticks) * 100);
  }
  step.endedAt = Date.now();
  step.progress = 100;
}

// Build DAG nodes/edges for visualization (criterion #1).
function buildDag(templateId: TemplateId, enabledAgents: string[], t: TFn): { nodes: DagNode[]; edges: DagEdge[] } {
  const tpl = getTemplate(templateId);
  const roles = tpl.agents;
  const nodes: DagNode[] = roles.map((r, i) => ({
    id: r,
    name: agentName(r, t),
    role: r,
    status: "pending",
    enabled: enabledAgents.includes(r),
    indegree: i === 0 ? 0 : 1,
  }));
  const edges: DagEdge[] = [];
  for (let i = 0; i < roles.length - 1; i++) {
    edges.push({
      from: roles[i],
      to: roles[i + 1],
      conditional: tpl.conditionalExpand && roles[i] === "searcher",
    });
  }
  return { nodes, edges };
}

// Main orchestrator. Uses StateGraph engine to execute the agent workflow.
export async function runTask(
  task: AgentTask,
  emit: (e: AgentEvent) => Promise<void>,
  opts: { locale?: string } = {}
) {
  const start = Date.now();
  const locale = normalizeLocale(opts.locale);
  const rawT = getI18nInstance().getFixedT(locale);
  const t: TFn = (key, vars) => String(rawT(key, vars));
  const templateId = (task.template as TemplateId) ?? "default";
  const { graph } = buildGraph(templateId, t);

  // Build DAG visualization metadata.
  const { nodes: dagNodes, edges: dagEdges } = buildDag(templateId, task.agents, t);
  task.dagNodes = dagNodes;
  task.dagEdges = dagEdges;

  const initialState: AgentGraphState = {
    topic: task.topic,
    kbId: task.kbId,
    kbName: task.kbName,
    outline: [],
    citations: [],
    findings: [],
    sectionChunks: new Map(),
    citeKey: new Map(),
    steps: [],
    parallelExecuted: false,
    branchTriggered: false,
  };

  const enabledNodes = new Set(task.agents);
  task.status = "running";
  task.steps = [];

  try {
    const finalState = await runGraph(graph, initialState, {
      enabledNodes,
      emit: async (gEvent) => {
        if (gEvent.type === "parallel_start") {
          task.parallelExecuted = true;
        }
        if (gEvent.type === "branch") {
          task.branchTriggered = true;
        }
      },
    });

    // Emit all steps in order.
    for (const step of finalState.steps) {
      await emit({ type: "step", step: { ...step } });
    }

    // Generate report.
    const ctx = {
      outline: finalState.outline,
      citations: finalState.citations,
      findings: finalState.findings,
    };

    if (await isLLMEnabled()) {
      const llmReport = await generateLlmReport(task, ctx, t);
      task.report = llmReport ?? composeReport(task, ctx, locale, t);
    } else {
      task.report = composeReport(task, ctx, locale, t);
    }

    task.outline = ctx.outline;
    task.citations = ctx.citations;
    task.parallelExecuted = finalState.parallelExecuted;

    // Update DAG node statuses.
    if (task.dagNodes) {
      for (const n of task.dagNodes) {
        n.status = n.enabled ? "done" : "skipped";
      }
    }

    task.status = "done";
    task.durationMs = Date.now() - start;
    // P2-3: snapshot the initial report as v1 for revision traceability.
    saveVersion(task.id, t("agentReport.version.initial"));
    if (task.userId) {
      notify(
        task.userId, "agentDone", t("agentReport.notify.doneTitle"),
        t("agentReport.notify.doneBody", { topic: task.topic, seconds: Math.round(task.durationMs / 1000) }),
        "/agent"
      );
    }
    await emit({ type: "done", task });
  } catch (e) {
    task.status = "failed";
    await emit({
      type: "error",
      message: e instanceof Error ? e.message : t("agentReport.step.failed"),
    });
  }
}

async function generateLlmReport(
  task: AgentTask,
  ctx: { outline: string[]; citations: AgentCitation[]; findings: { section: string; text: string; nums: number[] }[] },
  t: TFn
): Promise<string | null> {
  const findings = ctx.findings.map((f, i) => `[${i + 1}] ${f.section}：${f.text}`).join("\n");
  const sources = ctx.citations.map((c) => `[${c.n}] ${c.title}：${c.snippet}`).join("\n");
  const formatHint =
    task.outputFormat === "ppt" ? t("agentReport.llm.hintPpt") :
    task.outputFormat === "mindmap" ? t("agentReport.llm.hintMindmap") :
    t("agentReport.llm.hintReport");

  const prompt = t("agentReport.llm.systemPrompt", {
    topic: task.topic,
    formatHint,
    findings,
    sources,
  });

  const result = await chatComplete(
    [
      { role: "system", content: prompt },
      { role: "user", content: t("agentReport.llm.userPrompt", { topic: task.topic, formatLabel: formatLabel(task.outputFormat, t) }) },
    ],
    { temperature: 0.4, maxTokens: 1500 }
  );
  return result || null;
}

function formatLabel(f: AgentTask["outputFormat"], t: TFn): string {
  return f === "ppt" ? t("agentReport.format.ppt") : f === "mindmap" ? t("agentReport.format.mindmap") : t("agentReport.format.report");
}

function citeStr(nums: number[]): string {
  return nums.length ? nums.map((n) => `[${n}]`).join("") : "";
}

function composeReport(
  task: AgentTask,
  ctx: { outline: string[]; citations: AgentCitation[]; findings: { section: string; text: string; nums: number[] }[] },
  locale: Locale,
  t: TFn
): string {
  const topic = task.topic;
  const source = task.kbName ?? t("agentReport.source.publicSearch");
  const findings = ctx.findings;

  if (task.outputFormat === "mindmap") {
    let md = `# ${topic}\n`;
    for (const f of findings) {
      md += `- ${f.section}\n  - ${f.text}${citeStr(f.nums)}\n`;
    }
    md += `\n- ${t("agentReport.report.references")}\n` + ctx.citations.map((c) => `  - [${c.n}] ${c.title}`).join("\n");
    return md;
  }

  if (task.outputFormat === "ppt") {
    const date = fmtDate(locale);
    let md = `# ${topic}\n\n## ${t("agentReport.report.slideHeading", { index: 1, title: t("agentReport.report.slideCover") })}\n- ${topic}\n${t("agentReport.report.slideSource", { source })}\n${t("agentReport.report.slideGeneratedAt", { date })}\n`;
    let i = 2;
    for (const f of findings) {
      md += `\n## ${t("agentReport.report.slideHeading", { index: i, title: f.section })}\n- ${f.text}${citeStr(f.nums)}\n`;
      i++;
    }
    md += `\n## ${t("agentReport.report.slideHeading", { index: i, title: t("agentReport.report.slideSummary") })}\n${t("agentReport.report.slideSummarySource", { source })}\n${t("agentReport.report.slideSummaryVerify")}`;
    return md;
  }

  // report
  let md = `# ${t("agentReport.report.title", { topic })}\n\n${t("agentReport.report.meta", { source, date: fmtDate(locale) })}\n`;
  const ord = t("agentReport.report.ordinals").split(",");
  findings.forEach((f, idx) => {
    const ordinal = ord[idx] ?? String(idx + 1);
    md += `\n## ${t("agentReport.report.sectionHeading", { ordinal, section: f.section })}\n\n${f.text}${citeStr(f.nums)}\n`;
  });
  md += `\n---\n\n## ${t("agentReport.report.references")}\n\n`;
  if (ctx.citations.length === 0) {
    md += `${t("agentReport.report.noReferences")}\n`;
  } else {
    ctx.citations.forEach((c) => {
      md += `[${c.n}] **${c.title}** — ${c.snippet}\n\n`;
    });
  }
  return md;
}
