// Agent 调研 API（V4）。运行流 POST /api/agent/run 的 SSE（事件名
// init/step/done/error/end 冻结）在视图内用 @kai/shared/sse 消费。
// 响应 DTO 由 @kai/shared/contracts/responses 的 zod schema 推断并校验；
// 同时继续 re-export 共享领域类型供组件使用。
import type { TaskShareInput, TaskCommentInput } from "@kai/shared/contracts/agent";
import {
  AgentTasksResponseSchema,
  AgentTaskResponseEnvelopeSchema,
  AgentShareResponseSchema,
  AgentCommentsResponseSchema,
} from "@kai/shared/contracts/responses";
import type { AgentComment } from "@kai/shared/contracts/responses";
import type { AgentTask, ShareConfig } from "@kai/shared/agent/types";
import { request } from "./client";

export type {
  AgentTask,
  AgentStep,
  AgentCitation,
  AgentRole,
  StepStatus,
  TaskStatus,
  OutputFormat,
  DagNode,
  DagEdge,
  ReportVersion,
  Comment,
  ShareConfig,
  ExportFormat,
} from "@kai/shared/agent/types";
export type { AgentComment };

export async function fetchAgentTasks(scope?: "workspace"): Promise<AgentTask[]> {
  const url = scope === "workspace" ? "/api/agent/tasks?scope=workspace" : "/api/agent/tasks";
  const d = AgentTasksResponseSchema.parse(await request(url));
  return d.tasks ?? [];
}

/** 任务详情；404/无权时抛 ApiError，由调用方决定兜底。 */
export async function fetchAgentTask(id: string): Promise<AgentTask | null> {
  const d = AgentTaskResponseEnvelopeSchema.parse(
    await request(`/api/agent/tasks/${encodeURIComponent(id)}`)
  );
  return d.task ?? null;
}

export function deleteAgentTask(id: string): Promise<unknown> {
  return request(`/api/agent/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** PUT 手工编辑报告正文（报告增强）。 */
export async function saveAgentReport(id: string, report: string): Promise<{ task?: AgentTask }> {
  const d = AgentTaskResponseEnvelopeSchema.parse(
    await request(`/api/agent/tasks/${encodeURIComponent(id)}/report`, { method: "PUT", body: { report } })
  );
  return { task: d.task };
}

/** POST 恢复历史版本。 */
export async function restoreAgentVersion(taskId: string, versionId: string): Promise<{ task?: AgentTask }> {
  const d = AgentTaskResponseEnvelopeSchema.parse(
    await request(`/api/agent/tasks/${encodeURIComponent(taskId)}/versions/${encodeURIComponent(versionId)}`, {
      method: "POST",
    })
  );
  return { task: d.task };
}

/** GET 当前分享配置（与 PUT 同路径）。 */
export async function fetchAgentShare(
  taskId: string
): Promise<{ shareConfig?: ShareConfig | null }> {
  const d = AgentShareResponseSchema.parse(
    await request(`/api/agent/tasks/${encodeURIComponent(taskId)}/share`)
  );
  return { shareConfig: d.shareConfig };
}

/** PUT 分享配置（enabled/expiresAt/password/maxViews）。 */
export async function putAgentShare(
  taskId: string,
  body: TaskShareInput
): Promise<{ shareConfig?: ShareConfig | null }> {
  const d = AgentShareResponseSchema.parse(
    await request(`/api/agent/tasks/${encodeURIComponent(taskId)}/share`, { method: "PUT", body })
  );
  return { shareConfig: d.shareConfig };
}

export async function fetchAgentComments(taskId: string): Promise<AgentComment[]> {
  const d = AgentCommentsResponseSchema.parse(
    await request(`/api/agent/tasks/${encodeURIComponent(taskId)}/comments`)
  );
  return d.comments ?? [];
}

export function postAgentComment(
  taskId: string,
  body: TaskCommentInput
): Promise<unknown> {
  return request(`/api/agent/tasks/${encodeURIComponent(taskId)}/comments`, { method: "POST", body });
}

export function deleteAgentComment(taskId: string, commentId: string): Promise<unknown> {
  return request(`/api/agent/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(commentId)}`, {
    method: "DELETE",
  });
}
