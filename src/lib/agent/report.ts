// ---------------------------------------------------------------------------
// Agent report rendering (LLM-written or deterministic local fallback) for the
// three output formats (report / ppt / mindmap).
// ---------------------------------------------------------------------------
import type { AgentTask, AgentCitation } from "@kai/shared/agent/types";
import { chatComplete } from "@/lib/llm/provider";
import type { Locale } from "@kai/shared/i18n/translate";
import type { TFn } from "./workflow";

export interface ReportContext {
  outline: string[];
  citations: AgentCitation[];
  findings: { section: string; text: string; nums: number[] }[];
}

function fmtDate(locale: Locale) {
  return new Date().toLocaleString(locale === "en" ? "en-US" : "zh-CN", { hour12: false });
}

function formatLabel(f: AgentTask["outputFormat"], t: TFn): string {
  return f === "ppt" ? t("agentReport.format.ppt") : f === "mindmap" ? t("agentReport.format.mindmap") : t("agentReport.format.report");
}

function citeStr(nums: number[]): string {
  return nums.length ? nums.map((n) => `[${n}]`).join("") : "";
}

/** Ask the configured LLM to write the report; null falls back to local compose. */
export async function generateLlmReport(
  task: AgentTask,
  ctx: ReportContext,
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

/** Deterministic markdown report/ppt/mindmap used in demo mode or as LLM fallback. */
export function composeReport(
  task: AgentTask,
  ctx: ReportContext,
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
