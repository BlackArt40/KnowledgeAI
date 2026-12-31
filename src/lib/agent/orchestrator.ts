// ---------------------------------------------------------------------------
// Agent task orchestration: runs the template StateGraph (./workflow.ts) where
// the writer node composes and validates the report, emits step events, saves
// v1 and notifies the owner. Report formatting lives in ./report.ts; task
// lifecycle + run cancellation ownership stay here.
// ---------------------------------------------------------------------------
import { notify } from "@/lib/notifications/store";
import type { AgentTask, AgentStep } from "@kai/shared/agent/types";
import { runGraph } from "./graph";
import { saveVersion } from "./store";
import { getI18nInstance, normalizeLocale } from "@kai/shared/i18n/translate";
import type { TemplateId } from "@kai/shared/agent/templates";
import { buildDag, buildGraph, type AgentGraphState, type TFn } from "./workflow";
import { composeReport } from "./report";
import type { BranchCondition } from "./branch";
import { registerTaskRun, clearTaskRun } from "./cancellation";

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
  /** External cancellation signal (e.g. from an inline caller). */
  signal?: AbortSignal;
  /** Override per-node timeout for this run (defaults to env AGENT_NODE_TIMEOUT_MS / 120s). */
  nodeTimeoutMs?: number;
  /** Retries after the initial attempt on node failure/timeout (default 1; never on abort). */
  maxNodeRetries?: number;
  /** Backoff between node retries in ms (default 200; pass 0 in tests). */
  nodeRetryDelayMs?: number;
  /** Optional condition override for templates supporting conditional expansion. */
  branchCondition?: BranchCondition;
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
  const { graph } = buildGraph(templateId, t, paceMs, {
    locale,
    ...(opts.branchCondition ? { branchCondition: opts.branchCondition } : {}),
  });

  // Build DAG visualization metadata.
  const { nodes: dagNodes, edges: dagEdges } = buildDag(templateId, task.agents, t);
  task.dagNodes = dagNodes;
  task.dagEdges = dagEdges;

  const initialState: AgentGraphState = {
    topic: task.topic,
    outputFormat: task.outputFormat,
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
  task.branchTriggered = false;

  // Register in the process-local cancellation registry so SSE disconnect /
  // timeout or the explicit cancel route can abort this run by taskId.
  const runController = registerTaskRun(task.id);
  const onExternalAbort = () => {
    if (!runController.signal.aborted) {
      runController.abort(opts.signal?.reason ?? new Error("Agent run cancelled"));
    }
  };
  if (opts.signal?.aborted) onExternalAbort();
  else opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const finalState = await runGraph(graph, initialState, {
      enabledNodes,
      // runGraph budget counts executed (non-skipped) nodes and allows
      // maxSteps+1 entries: UI depth min 3 -> 4 core nodes; default 5 -> up
      // to 6 entries (planner, searcher, expand_search, analyzer, writer = 5).
      maxSteps: Number.isFinite(task.maxSteps) ? task.maxSteps : 50,
      signal: runController.signal,
      ...(opts.nodeTimeoutMs !== undefined ? { nodeTimeoutMs: opts.nodeTimeoutMs } : {}),
      ...(opts.maxNodeRetries !== undefined ? { maxRetries: opts.maxNodeRetries } : {}),
      ...(opts.nodeRetryDelayMs !== undefined ? { retryDelayMs: opts.nodeRetryDelayMs } : {}),
      emit: async (gEvent) => {
        if (gEvent.type === "parallel_start") {
          task.parallelExecuted = true;
        }
        if (gEvent.type === "branch" && gEvent.targets?.includes("expand_search")) {
          task.branchTriggered = true;
        }
      },
    });

    const ctx = {
      outline: finalState.outline,
      citations: finalState.citations,
      findings: finalState.findings,
    };

    // Report was produced by the writer DAG node. Only compose a local fallback
    // outside the graph when the writer node itself was disabled/skipped.
    task.report = finalState.report ?? composeReport(task, ctx, locale, t);
    task.steps = finalState.steps;
    task.outline = ctx.outline;
    task.citations = ctx.citations;
    task.parallelExecuted = finalState.parallelExecuted;
    task.branchTriggered = finalState.branchTriggered;

    // Emit all steps in order (includes the writer step when writer ran).
    for (const step of task.steps) {
      await emit({ type: "step", step: { ...step } });
    }

    // Update DAG node statuses from roles that actually produced a step.
    const executedRoles = new Set(task.steps.map((s) => s.role));
    if (task.dagNodes) {
      for (const n of task.dagNodes) {
        n.status = executedRoles.has(n.role) ? "done" : "skipped";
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
    task.durationMs = Date.now() - start;
    const message = runController.signal.aborted
      ? runController.signal.reason instanceof Error
        ? runController.signal.reason.message
        : "Agent run cancelled"
      : e instanceof Error ? e.message : t("agentReport.step.failed");
    await emit({
      type: "error",
      message,
    });
  } finally {
    opts.signal?.removeEventListener("abort", onExternalAbort);
    clearTaskRun(task.id, runController);
  }
}
