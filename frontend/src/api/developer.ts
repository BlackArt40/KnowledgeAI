// 开发者门户 API（Webhook 订阅与 API Key 调用日志）。
import type { CreateWebhookInput, UpdateWebhookInput } from "@kai/shared/contracts/webhooks";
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
