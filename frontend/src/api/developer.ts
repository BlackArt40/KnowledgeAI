// 开发者门户 API（V5，契约与 /api/webhooks、/api/integrations/*、
// /api/api-keys/logs 冻结一致）。
import type { CreateWebhookInput, UpdateWebhookInput } from "@kai/shared/contracts/webhooks";
import type { CreateBotInput, UpdateBotInput } from "@kai/shared/contracts/integrations";
import { request } from "./client";

export interface WebhookSub {
  id: string;
  name: string;
  url: string;
  secret: string;
  events: string[];
  active: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  failures: number;
  lastError: string | null;
}

export interface Delivery {
  id: string;
  subscriptionId: string;
  event: string;
  status: number | string;
  ts: number;
  latencyMs: number;
  detail?: string;
}

export interface CallLog {
  id: string;
  keyId: string;
  endpoint: string;
  method: string;
  status: number;
  ts: number;
  latencyMs: number;
}

export async function fetchWebhooks(): Promise<{ webhooks: WebhookSub[]; deliveries: Delivery[] }> {
  const d = await request<{ webhooks?: WebhookSub[]; deliveries?: Delivery[] }>("/api/webhooks");
  return { webhooks: d?.webhooks ?? [], deliveries: d?.deliveries ?? [] };
}

export function createWebhook(body: CreateWebhookInput): Promise<unknown> {
  return request("/api/webhooks", { method: "POST", body });
}

export function patchWebhook(id: string, body: UpdateWebhookInput): Promise<unknown> {
  return request(`/api/webhooks/${encodeURIComponent(id)}`, { method: "PATCH", body });
}

export function deleteWebhook(id: string): Promise<unknown> {
  return request(`/api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function testWebhook(id: string): Promise<unknown> {
  return request(`/api/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" });
}

export async function fetchCallLogs(): Promise<CallLog[]> {
  const d = await request<{ logs?: CallLog[] }>("/api/api-keys/logs");
  return d?.logs ?? [];
}

// ── 集成（P7-2）：群机器人 / Notion·Confluence 同步 ─────────────────────
export interface BotBinding {
  id: string;
  name: string;
  platform: string;
  kbId: string;
  kbName?: string;
  active: boolean;
  calls: number;
  createdAt: number;
}

export async function fetchBots(): Promise<BotBinding[]> {
  const d = await request<{ bots?: BotBinding[] }>("/api/integrations/bot");
  return d?.bots ?? [];
}

export function createBot(body: CreateBotInput): Promise<{ bot: { token: string; id: string } }> {
  return request("/api/integrations/bot", { method: "POST", body });
}

export function patchBot(id: string, body: UpdateBotInput): Promise<unknown> {
  return request(`/api/integrations/bot/${encodeURIComponent(id)}`, { method: "PATCH", body });
}

export function deleteBot(id: string): Promise<unknown> {
  return request(`/api/integrations/bot/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export interface SyncResult {
  source: "notion" | "confluence";
  imported?: number;
  skipped?: number;
  failed?: number;
}

export function runSync(
  source: "notion" | "confluence",
  body: { kbId: string; databaseId?: string; spaceKey?: string }
): Promise<SyncResult> {
  return request(`/api/integrations/sync/${source}`, { method: "POST", body });
}
