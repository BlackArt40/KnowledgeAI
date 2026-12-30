// 用量计量与配额 API（GET /api/usage）。
import { request } from "./client";
import type { Usage } from "@kai/shared/billing/types";

export type { Usage } from "@kai/shared/billing/types";

export interface WorkspaceUsage {
  usage: {
    workspaceId: string;
    qaUsed: number;
    qaLimit: number | null;
    storageUsed: number;
    storageLimit: number | null;
    agentTasks: number;
    agentLimit: number | null;
    kbCount: number;
  };
  plan: string;
  userUsage?: Usage;
  members?: {
    email: string;
    name: string;
    role: string;
    linked: boolean;
    qaUsed: number;
    apiCalls: number;
    agentTasks: number;
  }[];
}

export async function fetchUsage(): Promise<WorkspaceUsage> {
  return request<WorkspaceUsage>("/api/usage");
}
