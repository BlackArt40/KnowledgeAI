export type PlanId = "free" | "pro" | "enterprise";

export interface Plan {
  id: PlanId;
  name: string;
  price: number | null; // null = 定制
  period: string;
  highlight?: boolean;
  qaLimit: number | null; // null = 无限
  kbLimit: number | null;
  docLimit: number | null;
  agent: boolean;
  api: boolean;
  seats: number | null;
  support: string;
  features: string[];
}

export interface UsagePoint {
  date: string;
  qa: number;
  api: number;
  agent: number;
}

export interface Usage {
  qaUsed: number;
  qaLimit: number | null;
  apiCalls: number;
  storageUsed: number; // bytes
  storageLimit: number | null;
  agentTasks: number;
  agentLimit: number | null;
  trend: UsagePoint[];
}
