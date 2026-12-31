// ---------------------------------------------------------------------------
// Agent workflow definition + graph nodes (planner → searcher → analyzer →
// writer). Contains the static StateGraph construction, source gathering and
// citation dedupe; report rendering lives in ./report.ts and task lifecycle in
// ./orchestrator.ts.
// ---------------------------------------------------------------------------
import { retrieve } from "@/lib/rag/retriever";
import { embed, cosine } from "@/lib/llm/embeddings";
import { getKb, listDocuments, canViewDoc } from "@/lib/kb/store";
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
import type { Locale } from "@kai/shared/i18n/translate";
import { GraphBuilder } from "./graph";
import type { GraphState, GraphEvent } from "./graph";
import { getTemplate } from "@kai/shared/agent/templates";
import type { TemplateId, WorkflowTemplate } from "@kai/shared/agent/templates";
import { BranchConditionSchema, conditionRouter, type BranchCondition } from "./branch";
import {
  PlannerOutputSchema,
  SearcherOutputSchema,
  SearchExpansionSchema,
  AnalyzerOutputSchema,
  WriterOutputSchema,
  type ReportDocument,
} from "./schemas";
import { writeReport } from "./report";

export type TFn = (key: string, vars?: Record<string, string | number>) => string;

export type Section = WorkflowTemplate["sections"][number];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 8);
}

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
export interface AgentGraphState extends GraphState {
  topic: string;
  outputFormat?: AgentTask["outputFormat"];
  kbId?: string;
  kbName?: string;
  /** 任务属主（请求者）：检索权限过滤按此人判定，缺失时按非 owner 安全降级。 */
  userId?: string;
  workspaceId?: string;
  outline: string[];
  citations: AgentCitation[];
  findings: { section: string; text: string; nums: number[] }[];
  sectionChunks: Map<string, RetrievedChunk[]>;
  citeKey: Map<string, number>;
  steps: AgentStep[];
  parallelExecuted: boolean;
  branchTriggered: boolean;
  report?: string;
  reportDocument?: ReportDocument;
}

export interface BuildGraphOptions {
  locale?: Locale;
  /** Override the research-sufficiency branch condition (default: citations.length < 2). */
  branchCondition?: BranchCondition;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Agent run cancelled");
}

/** Pacing delay for demo-mode step animation; 0 = no artificial wait. */
async function animateProgress(step: AgentStep, durationMs: number, signal?: AbortSignal) {
  if (durationMs <= 0) {
    throwIfAborted(signal);
    step.endedAt = Date.now();
    step.progress = 100;
    return;
  }
  const ticks = 10;
  for (let i = 1; i <= ticks; i++) {
    throwIfAborted(signal);
    await sleep(durationMs / ticks);
    step.progress = Math.round((i / ticks) * 100);
  }
  step.endedAt = Date.now();
  step.progress = 100;
}

// Build the StateGraph for a given template.
export function buildGraph(
  templateId: TemplateId,
  t: TFn,
  paceMs = 0,
  options?: BuildGraphOptions
) {
  const tpl = getTemplate(templateId);
  const SECTIONS = tpl.sections;
  const locale: Locale = options?.locale ?? "zh-CN";
  const builder = new GraphBuilder<AgentGraphState>();

  // Planner node
  builder.addNode("planner", t("common.agentNames.planner"), async (state, _emit, ctx) => {
    throwIfAborted(ctx?.signal);
    const plannerStep: AgentStep = {
      role: "planner", name: t("common.agentNames.planner"), status: "running", progress: 0,
      detail: t("agentReport.step.planning"), startedAt: Date.now(),
    };
    const steps = [...state.steps, plannerStep];
    await animateProgress(plannerStep, paceMs, ctx?.signal);
    const outline = SECTIONS.map((s) => s.title);
    plannerStep.detail = t("agentReport.step.planned", { count: outline.length });
    plannerStep.result = t("agentReport.step.planResultTopic", { topic: state.topic }) + "\n" + outline.map((o) => `- ${o}`).join("\n");
    plannerStep.status = "done";
    return PlannerOutputSchema.parse({ outline, steps });
  });

  // Searcher node
  builder.addNode("searcher", t("common.agentNames.searcher"), async (state, emit, ctx) => {
    throwIfAborted(ctx?.signal);
    const searcherStep: AgentStep = {
      role: "searcher", name: t("common.agentNames.searcher"), status: "running", progress: 0,
      detail: t("agentReport.step.searching"), startedAt: Date.now(),
    };
    const steps = [...state.steps, searcherStep];

    // 1. Gather internal KB + external results for each outline section.
    const { sectionChunks, externalResults, parallelExecuted } =
      await gatherSources(state, SECTIONS, tpl.parallelSearch, emit, { signal: ctx?.signal });

    // 2. Build deduplicated citations across KB + external sources.
    const { citations, internalCount, externalCount } =
      buildCitations(state, SECTIONS, sectionChunks, externalResults, t);

    await animateProgress(searcherStep, paceMs, ctx?.signal);

    searcherStep.detail = t("agentReport.step.searched", {
      count: citations.length,
      internal: internalCount,
      external: externalCount,
    });
    searcherStep.status = "done";
    return SearcherOutputSchema.parse({
      sectionChunks, citeKey: state.citeKey, citations, parallelExecuted, steps,
    });
  });

  // Analyzer node
  builder.addNode("analyzer", t("common.agentNames.analyzer"), async (state, _emit, ctx) => {
    throwIfAborted(ctx?.signal);
    const analyzerStep: AgentStep = {
      role: "analyzer", name: t("common.agentNames.analyzer"), status: "running", progress: 0,
      detail: t("agentReport.step.analyzing"), startedAt: Date.now(),
    };
    const steps = [...state.steps, analyzerStep];
    await animateProgress(analyzerStep, paceMs, ctx?.signal);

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
    return AnalyzerOutputSchema.parse({ findings, steps });
  });

  // Writer node: report synthesis genuinely happens here inside the DAG.
  builder.addNode("writer", t("common.agentNames.writer"), async (state, _emit, ctx) => {
    throwIfAborted(ctx?.signal);
    const writerStep: AgentStep = {
      role: "writer", name: t("common.agentNames.writer"), status: "running", progress: 0,
      detail: t("agentReport.step.writing"), startedAt: Date.now(),
    };
    const steps = [...state.steps, writerStep];
    await animateProgress(writerStep, paceMs, ctx?.signal);

    const output = await writeReport(
      {
        topic: state.topic,
        outputFormat: state.outputFormat ?? "report",
        kbName: state.kbName,
      },
      {
        outline: state.outline,
        citations: state.citations,
        findings: state.findings,
      },
      locale,
      t,
      ctx?.signal
    );

    throwIfAborted(ctx?.signal);
    writerStep.detail = t("agentReport.step.written", { count: output.reportDocument.sections.length });
    writerStep.result = output.report;
    writerStep.status = "done";
    return WriterOutputSchema.parse({ ...output, steps });
  });

  // Edges
  builder.setEntry("planner");
  builder.addEdge("planner", "searcher");
  const useBranch = tpl.conditionalExpand || options?.branchCondition !== undefined;
  if (useBranch) {
    // Real two-arm branch: insufficient sources -> expand_search (sets
    // branchTriggered=true) -> analyzer; sufficient -> straight to analyzer
    // (branchTriggered stays false). Only the selected target is notified.
    const condition = BranchConditionSchema.parse(
      options?.branchCondition ?? { path: "citations.length", op: "lt", value: 2 }
    );
    builder.addNode("expand_search", t("common.agentNames.searcher"), async (state, emit, ctx) => {
      throwIfAborted(ctx?.signal);
      const { sectionChunks: extraChunks, externalResults } =
        await gatherSources(state, SECTIONS, tpl.parallelSearch, emit, {
          signal: ctx?.signal,
          querySuffix: " deep-dive",
        });
      throwIfAborted(ctx?.signal);
      const mergedChunks = new Map(state.sectionChunks);
      for (const [id, chunks] of extraChunks) {
        mergedChunks.set(id, [...(mergedChunks.get(id) ?? []), ...chunks]);
      }
      const { citations } = buildCitations(
        state, SECTIONS, extraChunks, externalResults, t, state.citations
      );
      return SearchExpansionSchema.parse({
        sectionChunks: mergedChunks,
        citations,
        branchTriggered: true,
      });
    }, { auxiliary: true });
    builder.addEdge("searcher", "analyzer", conditionRouter(condition, "expand_search", "analyzer"));
    builder.addEdge("expand_search", "analyzer");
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

/** Fetch internal KB chunks + external web results for each outline section. */
async function gatherSources(
  state: AgentGraphState,
  sections: Section[],
  parallelSearch: boolean,
  emit?: (e: GraphEvent) => Promise<void>,
  opts?: { signal?: AbortSignal; querySuffix?: string }
): Promise<{
  sectionChunks: Map<string, RetrievedChunk[]>;
  externalResults: Map<string, ExternalResult[]>;
  parallelExecuted: boolean;
}> {
  const signal = opts?.signal;
  const suffix = opts?.querySuffix ?? "";
  throwIfAborted(signal);
  const hasKb = !!state.kbId;
  const hasExternal = isExternalEnabled() || !hasKb; // external queries real ArXiv/GitHub/Web; empty on failure
  const topic = `${state.topic}${suffix}`;
  const sectionChunks = new Map<string, RetrievedChunk[]>();
  const externalResults = new Map<string, ExternalResult[]>();

  if (hasKb) {
    const kb = getKb(state.kbId!);
    const topK = kb?.settings.topK ?? 5;
    // 权限前置到 retrieve 内部截断与 rerank 之前：非 owner 只能召回自己可见的文档。
    // 缺 userId 时传 ""（永不等于 ownerId），私有文档一律不可见，绝不放行全量私有内容。
    const visibleDocIds = kb
      ? new Set(
          listDocuments(kb.id)
            .filter((d) =>
              canViewDoc(kb, d, state.userId ?? "", state.workspaceId ?? kb.workspaceId)
            )
            .map((d) => d.id)
        )
      : undefined;

    if (parallelSearch) {
      await emit?.({ type: "parallel_start", nodeId: "searcher", targets: sections.map(s => s.id), detail: `${sections.length} sections in parallel` });
      const results = await Promise.all(
        sections.map((s) => retrieve(state.kbId!, `${topic} ${s.title}`, topK, visibleDocIds))
      );
      sections.forEach((s, i) => sectionChunks.set(s.id, results[i]));
      await emit?.({ type: "parallel_end", nodeId: "searcher", targets: sections.map(s => s.id) });
    } else {
      for (const s of sections) {
        throwIfAborted(signal);
        const chunks = await retrieve(state.kbId!, `${topic} ${s.title}`, topK, visibleDocIds);
        sectionChunks.set(s.id, chunks);
      }
    }
  }
  throwIfAborted(signal);

  // External search (criterion #1: Agent 同时检索内部 KB + 外部 Web).
  if (hasExternal) {
    const globalResults = await searchExternal(`${topic}`, { maxPerSource: 4, deepCrawlTopN: 0 });
    throwIfAborted(signal);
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
  t: TFn,
  baseCitations: AgentCitation[] = []
): { citations: AgentCitation[]; internalCount: number; externalCount: number } {
  const citations: AgentCitation[] = [...baseCitations];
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

// Build DAG nodes/edges for visualization (criterion #1).
export function buildDag(templateId: TemplateId, enabledAgents: string[], t: TFn): { nodes: DagNode[]; edges: DagEdge[] } {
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
