// ---------------------------------------------------------------------------
// Agent task orchestration: runs the template StateGraph (./workflow.ts),
// emits step events, renders the report (./report.ts), persists v1 and
// notifies the owner. Workflow graph construction and report formatting live
// in sibling modules; keep this file focused on task lifecycle.
// ---------------------------------------------------------------------------
import { isLLMEnabled } from "@/lib/llm/provider";
import { notify } from "@/lib/notifications/store";
import type { AgentTask, AgentStep } from "@kai/shared/agent/types";
import { runGraph } from "./graph";
import { saveVersion } from "./store";
import { getI18nInstance, normalizeLocale } from "@kai/shared/i18n/translate";
import type { TemplateId } from "@kai/shared/agent/templates";
import { buildDag, buildGraph, type AgentGraphState, type TFn } from "./workflow";
import { composeReport, generateLlmReport } from "./report";

export interface AgentEvent {
  type: "step" | "done" | "error";
  step?: AgentStep;
  task?: AgentTask;
  message?: string;
}

export interface RunTaskOptions {
  locale?: string;
  /** Per-step progress pacing in ms (demo-only; default 0 = no artificial wait). */
  progressPaceMs?: number;
}

export async function runTask(
  task: AgentTask,
  emit: (e: AgentEvent) => Promise<void>,
  opts: RunTaskOptions = {}
) {
  const start = Date.now();
  const locale = normalizeLocale(opts.locale);
  const rawT = getI18nInstance().getFixedT(locale);
  const t: TFn = (key, vars) => String(rawT(key, vars));
  const templateId = (task.template as TemplateId) ?? "default";
  const envPace = Number(process.env.AGENT_PROGRESS_PACE_MS || 0);
  const paceMs = opts.progressPaceMs ?? (Number.isFinite(envPace) && envPace > 0 ? envPace : 0);
  const { graph } = buildGraph(templateId, t, paceMs);

  // Build DAG visualization metadata.
  const { nodes: dagNodes, edges: dagEdges } = buildDag(templateId, task.agents, t);
  task.dagNodes = dagNodes;
  task.dagEdges = dagEdges;

  const initialState: AgentGraphState = {
    topic: task.topic,
    kbId: task.kbId,
    kbName: task.kbName,
    userId: task.userId,
    workspaceId: task.workspaceId,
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
    // Snapshot the initial report as v1 for revision traceability.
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
