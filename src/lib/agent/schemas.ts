// Zod schemas for DAG node updates and the structured report produced by the
// writer node. Runtime state keeps Maps on `sectionChunks`/`citeKey`, so those
// are validated as Map instances while plain JSON parts get strict field checks.
import { z } from "zod";
import type { RetrievedChunk } from "@/lib/rag/types";

const AgentCitationOutputSchema = z.object({
  n: z.number().int(),
  title: z.string(),
  source: z.string(),
  snippet: z.string(),
  score: z.number(),
});

const AgentStepOutputSchema = z.object({
  role: z.enum(["planner", "searcher", "analyzer", "writer"]),
  name: z.string(),
  status: z.enum(["pending", "running", "done", "skipped"]),
  progress: z.number(),
  detail: z.string(),
  result: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});

const ReportSectionSchema = z.object({
  title: z.string().min(1),
  content: z.string(),
  citations: z.array(z.number().int()),
});

/** Structured report artifact kept alongside the external Markdown `task.report`. */
export const StructuredReportSchema = z.object({
  topic: z.string(),
  format: z.enum(["report", "ppt", "mindmap"]),
  sections: z.array(ReportSectionSchema),
  citations: z.array(AgentCitationOutputSchema),
  markdown: z.string().min(1),
});

export type ReportDocument = z.infer<typeof StructuredReportSchema>;

export const PlannerOutputSchema = z.object({
  outline: z.array(z.string()).min(1),
  steps: z.array(AgentStepOutputSchema),
});

const sectionChunksSchema = z.custom<Map<string, RetrievedChunk[]>>(
  (value) => value instanceof Map
);
const citeKeySchema = z.custom<Map<string, number>>((value) => value instanceof Map);

export const SearcherOutputSchema = z.object({
  sectionChunks: sectionChunksSchema,
  citeKey: citeKeySchema,
  citations: z.array(AgentCitationOutputSchema),
  parallelExecuted: z.boolean(),
  steps: z.array(AgentStepOutputSchema),
});

export const SearchExpansionSchema = z.object({
  sectionChunks: sectionChunksSchema,
  citations: z.array(AgentCitationOutputSchema),
  branchTriggered: z.boolean(),
});

export const AnalyzerOutputSchema = z.object({
  findings: z.array(
    z.object({
      section: z.string(),
      text: z.string(),
      nums: z.array(z.number().int()),
    })
  ),
  steps: z.array(AgentStepOutputSchema),
});

export const WriterOutputSchema = z.object({
  report: z.string().min(1),
  reportDocument: StructuredReportSchema,
  steps: z.array(AgentStepOutputSchema),
});
