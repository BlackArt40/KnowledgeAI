// 全部历史任务页的纯筛选与展示辅助（与 UI 解耦，便于单测）。
import type { AgentTask, OutputFormat, TaskStatus } from "@kai/shared/agent/types";

export type StatusFilter = "all" | TaskStatus;
export type FormatFilter = "all" | OutputFormat;

export interface TaskFilterInput {
  query: string;
  status: StatusFilter;
  format: FormatFilter;
}

export function filterAgentTasks(tasks: AgentTask[], { query, status, format }: TaskFilterInput): AgentTask[] {
  const q = query.trim().toLowerCase();
  return tasks
    .filter((t) => {
      if (status !== "all" && t.status !== status) return false;
      if (format !== "all" && t.outputFormat !== format) return false;
      if (!q) return true;
      return [t.topic, t.kbName ?? "", t.report ?? ""].some((field) => field.toLowerCase().includes(q));
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 卡片列表用的报告纯文本摘要：去掉常见 Markdown 标记并压缩空白。 */
export function plainSnippet(markdown: string | undefined, max = 88): string {
  const clean = (markdown ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function statusLabelKey(status: TaskStatus): string {
  const map: Record<TaskStatus, string> = {
    done: "page.agent.done",
    running: "page.agent.running",
    failed: "page.dashboard.failed",
    queued: "page.dashboard.queued",
  };
  return map[status] ?? "page.dashboard.queued";
}

export function statusPillClass(status: TaskStatus): string {
  const map: Record<TaskStatus, string> = {
    done: "pill-ok",
    running: "pill-run",
    failed: "pill-bad",
    queued: "pill-muted",
  };
  return map[status] ?? "pill-muted";
}

export function formatLabelKey(format: OutputFormat): string {
  const map: Record<OutputFormat, string> = {
    report: "page.agent.researchReport",
    ppt: "page.agent.pptOutline",
    mindmap: "page.agent.mindMap",
  };
  return map[format] ?? "page.agent.researchReport";
}

export function stepStatusLabelKey(status: string): string {
  if (status === "done") return "page.agent.done";
  if (status === "running") return "page.agent.running";
  if (status === "skipped") return "page.agent.skipped";
  return "page.dashboard.queued";
}

export function safeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
