// ---------------------------------------------------------------------------
// 内存读路径的规模快照（ADR-0001）。
//
// 各领域 store 是 `globalThis` 上的进程内单例，PostgreSQL 只做写穿。要判断
// 「内存读真源」是否仍是合适形态，先得能量化：一次水合载入多少行、各 store
// 现在多大。本模块只读快照，不初始化 store（未初始化记 0），也不做业务判断。
// ---------------------------------------------------------------------------

import { getGlobalSlot } from "./global-slot";

type Scope = Record<string, unknown>;

function raw(key: string): unknown {
  return getGlobalSlot<unknown>(key);
}

function field(key: string, name: string): unknown {
  return (raw(key) as Scope | undefined)?.[name];
}

function sizeOf(value: unknown): number {
  if (value instanceof Map || value instanceof Set) return value.size;
  if (Array.isArray(value)) return value.length;
  return 0;
}

/** `Map<string, T[]>`（按用户分组的通知/发票等）统计内层数组总长度。 */
function groupedCount(value: unknown): number {
  if (!(value instanceof Map)) return 0;
  let total = 0;
  for (const inner of value.values()) total += sizeOf(inner);
  return total;
}

/** `Map<string, Map<string, T>>`（模型配置）统计内层条目总数。 */
function nestedCount(value: unknown): number {
  if (!(value instanceof Map)) return 0;
  let total = 0;
  for (const inner of value.values()) total += sizeOf(inner);
  return total;
}

export interface StoreFootprint {
  users: number;
  kbs: number;
  docs: number;
  conversations: number;
  agentTasks: number;
  modelConfigs: number;
  notifications: number;
  teamMembers: number;
  workspaces: number;
  apiKeys: number;
  webhookSubscriptions: number;
  kgEntities: number;
  kgRelations: number;
  uploadSessions: number;
  /** 上述条目数之和（不含日志/投递记录等无界数组）。 */
  total: number;
}

/** 各 store 当前条目数；未初始化的 store 记 0。 */
export function getStoreFootprint(): StoreFootprint {
  const fp = {
    users: sizeOf(field("__KAI_USER_STORE__", "users")),
    kbs: sizeOf(field("__KAI_KB_STORE__", "kbs")),
    docs: sizeOf(field("__KAI_KB_STORE__", "docs")),
    conversations: sizeOf(field("__KAI_CHAT_STORE__", "conversations")),
    agentTasks: sizeOf(field("__KAI_AGENT_STORE__", "tasks")),
    modelConfigs: nestedCount(raw("__KAI_MODEL_STORE__")),
    notifications: groupedCount(field("__KAI_NOTIF_STORE__", "notificationsByUser")),
    teamMembers: sizeOf(field("__KAI_TEAM_STORE__", "members")),
    workspaces: sizeOf(raw("__KAI_WORKSPACE_STORE__")),
    apiKeys: sizeOf(field("__KAI_APIKEY_STORE__", "keys")),
    webhookSubscriptions: sizeOf(field("__KAI_WEBHOOK_STORE__", "subs")),
    kgEntities: sizeOf(field("__KAI_GRAPH_STORE__", "entities")),
    kgRelations: sizeOf(field("__KAI_GRAPH_STORE__", "relations")),
    uploadSessions: sizeOf(raw("__KAI_UPLOAD_STORE__")),
  };
  return {
    ...fp,
    total:
      fp.users +
      fp.kbs +
      fp.docs +
      fp.conversations +
      fp.agentTasks +
      fp.modelConfigs +
      fp.notifications +
      fp.teamMembers +
      fp.workspaces +
      fp.apiKeys +
      fp.webhookSubscriptions +
      fp.kgEntities +
      fp.kgRelations +
      fp.uploadSessions,
  };
}
