// ---------------------------------------------------------------------------
// Agent report rendering: the DAG `writer` node calls `writeReport` to produce
// and zod-validate the structured report + its external Markdown string. Local
// composition (`composeReport`) is the deterministic fallback and is also used
// if the writer node itself is disabled.
// ---------------------------------------------------------------------------
import { z } from "zod";
import type { AgentTask, AgentCitation } from "@kai/shared/agent/types";
import { chatComplete, isLLMEnabled } from "@/lib/llm/provider";
import type { Locale } from "@kai/shared/i18n/translate";
import type { TFn } from "./workflow";
import { StructuredReportSchema, WriterOutputSchema, type ReportDocument } from "./schemas";

type ReportTaskShape = Pick<AgentTask, "topic" | "outputFormat" | "kbName">;

export interface ReportContext {
  outline: string[];
  citations: AgentCitation[];
  findings: { section: string; text: string; nums: number[] }[];
}

const LlmReportJsonSchema = z.object({
  markdown: z.string().min(1),
  sections: z.array(
    z.object({
      title: z.string().min(1),
      content: z.string(),
      citations: z.array(z.number().int()),
    })
  ).min(1),
});

function fmtDate(locale: Locale) {
  return new Date().toLocaleString(locale === "en" ? "en-US" : "zh-CN", { hour12: false });
}

function formatLabel(f: AgentTask["outputFormat"], t: TFn): string {
  return f === "ppt" ? t("agentReport.format.ppt") : f === "mindmap" ? t("agentReport.format.mindmap") : t("agentReport.format.report");
}

function citeStr(nums: number[]): string {
  return nums.length ? nums.map((n) => `[${n}]`).join("") : "";
}

/** Ask the configured LLM to write the report inside the writer DAG node. */
async function generateLlmReport(
  task: ReportTaskShape,
  ctx: ReportContext,
  t: TFn,
  signal?: AbortSignal
): Promise<string> {
  const findings = ctx.findings.map((f, i) => `[${i + 1}] ${f.section}：${f.text}`).join("\n");
  const sources = ctx.citations.map((c) => `[${c.n}] ${c.title}：${c.snippet}`).join("\n");
  const formatHint =
    task.outputFormat === "ppt" ? t("agentReport.llm.hintPpt") :
    task.outputFormat === "mindmap" ? t("agentReport.llm.hintMindmap") :
    t("agentReport.llm.hintReport");

  const prompt = `${t("agentReport.llm.systemPrompt", {
    topic: task.topic,
    formatHint,
    findings,
    sources,
  })}\n\n${t("agentReport.llm.jsonInstruction")}`;

  return chatComplete(
    [
      { role: "system", content: prompt },
      { role: "user", content: t("agentReport.llm.userPrompt", { topic: task.topic, formatLabel: formatLabel(task.outputFormat, t) }) },
    ],
    { temperature: 0.4, maxTokens: 1500, signal }
  );
}

function findingsToSections(ctx: ReportContext): ReportDocument["sections"] {
  return ctx.findings.map((f) => ({
    title: f.section,
    content: f.text,
    citations: [...f.nums],
  }));
}

/** Pull the first balanced top-level `{...}` slice out of optional code fences. */
function parseJsonCandidate(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * Validate LLM output into a structured report. Supports structured JSON and
 * legacy plain-Markdown replies; malformed/empty JSON falls back to local
 * structured assembly (never raw broken JSON and never `{}`).
 */
function resolveStructuredReport(
  raw: string | undefined,
  task: ReportTaskShape,
  ctx: ReportContext,
  locale: Locale,
  t: TFn
): { report: string; reportDocument: ReportDocument } {
  const trimmed = (raw ?? "").trim();
  const looksLikeJson = trimmed.startsWith("{") || /```json\b/i.test(trimmed) || /```\s*\{/.test(trimmed);
  if (looksLikeJson) {
    const parsed = LlmReportJsonSchema.safeParse(parseJsonCandidate(trimmed));
    if (parsed.success) {
      const reportDocument = StructuredReportSchema.parse({
        topic: task.topic,
        format: task.outputFormat,
        sections: parsed.data.sections,
        citations: ctx.citations,
        markdown: parsed.data.markdown,
      });
      return { report: reportDocument.markdown, reportDocument };
    }
  } else if (trimmed) {
    const sections = findingsToSections(ctx);
    const reportDocument = StructuredReportSchema.parse({
      topic: task.topic,
      format: task.outputFormat,
      sections: sections.length ? sections : [{ title: task.topic, content: trimmed, citations: [] }],
      citations: ctx.citations,
      markdown: trimmed,
    });
    return { report: reportDocument.markdown, reportDocument };
  }

  const markdown = composeReport(task, ctx, locale, t);
  const fallbackSections = findingsToSections(ctx);
  const reportDocument = StructuredReportSchema.parse({
    topic: task.topic,
    format: task.outputFormat,
    sections: fallbackSections.length
      ? fallbackSections
      : [{ title: task.topic, content: markdown, citations: ctx.citations.map((c) => c.n) }],
    citations: ctx.citations,
    markdown,
  });
  return { report: reportDocument.markdown, reportDocument };
}

/**
 * Writer node entry point: LLM synthesis (when configured) or local structured
 * assembly, validated by zod before returning to `runGraph`.
 */
export async function writeReport(
  task: ReportTaskShape,
  ctx: ReportContext,
  locale: Locale,
  t: TFn,
  signal?: AbortSignal
): Promise<{ report: string; reportDocument: ReportDocument }> {
  const llmText = (await isLLMEnabled()) ? await generateLlmReport(task, ctx, t, signal) : "";
  const resolved = resolveStructuredReport(llmText, task, ctx, locale, t);
  return WriterOutputSchema.omit({ steps: true }).parse(resolved);
}

/** Deterministic markdown report/ppt/mindmap used in demo mode or as LLM fallback. */
export function composeReport(
  task: ReportTaskShape,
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
