// Agent 调研 / 任务协作（评论 / 报告 / 分享 / 版本）的请求体契约。
import { z } from "zod";
import { nonBlank } from "./fields";

/** POST /api/agent/run —— SSE 调研任务（src/lib/agent/run-handler.ts 消费） */
export const AgentRunRequest = z.object({
  topic: nonBlank("调研主题不能为空").describe("调研主题"),
  kbId: z.string().optional().describe("限定知识库（须为本人所有）"),
  outputFormat: z.enum(["report", "ppt", "mindmap"], "outputFormat 非法").optional().describe("产出格式"),
  agents: z
    .array(z.enum(["planner", "searcher", "analyzer", "writer"]))
    .optional()
    .describe("参与的子 Agent"),
  maxSteps: z.number().optional().describe("最大步数（默认 5）"),
  template: z.string().optional().describe("调研模板 ID"),
});
export type AgentRunInput = z.infer<typeof AgentRunRequest>;

/** POST /api/agent/tasks/[id]/comments */
export const TaskCommentRequest = z.object({
  text: nonBlank("评论内容无效"),
  parentId: z.string().optional(),
  citeN: z.number().optional(),
});
export type TaskCommentInput = z.infer<typeof TaskCommentRequest>;

/** PATCH /api/agent/tasks/[id]/report */
export const TaskReportRequest = z.object({
  report: nonBlank("报告内容无效"),
});
export type TaskReportInput = z.infer<typeof TaskReportRequest>;

/** PATCH /api/agent/tasks/[id]/share —— 全部可选，缺省即不改 */
export const TaskShareRequest = z.object({
  enabled: z.boolean().optional(),
  expiresAt: z.number().nullable().optional(),
  password: z.string().nullable().optional(),
  maxViews: z.number().nullable().optional(),
});
export type TaskShareInput = z.infer<typeof TaskShareRequest>;

/** POST /api/agent/tasks/[id]/versions */
export const TaskVersionRequest = z.object({
  label: z.string().optional(),
});
export type TaskVersionInput = z.infer<typeof TaskVersionRequest>;
