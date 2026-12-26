// 用户自定义模型（settings/models tab）。apiKey 只存掩码（服务端加密），
// 前端永不回显明文；编辑时留空表示保留原密钥（不把空串发给 PATCH）。
import { api } from "./client";

export interface ModelConfigSafe {
  id: string;
  name: string;
  provider: string;
  providerName: string;
  apiKeyMasked: string;
  hasKey: boolean;
  baseUrl: string;
  chatModel: string;
  embeddingModel: string;
  enabled: boolean;
  isDefault: boolean;
  lastTestedAt: number | null;
  lastTestOk: boolean | null;
  createdAt: number;
}

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl?: string;
  docsUrl?: string;
  needsKey?: boolean;
  keyPlaceholder?: string;
  keyHint?: string;
  chatModels: string[];
  embeddingModels: string[];
}

export interface ModelList {
  models: ModelConfigSafe[];
  providers: ProviderPreset[];
}

export interface ModelTestResult {
  ok: boolean;
  reply?: string;
  latency?: number;
  model?: ModelConfigSafe;
}

export interface FetchedModelsResult {
  ok: boolean;
  models: string[];
  chat: string[];
  embedding: string[];
  count: number;
  latency: number;
}

export interface ModelInputBody {
  name?: string;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  chatModel?: string;
  embeddingModel?: string;
}

export function fetchModels(): Promise<ModelList> {
  return api.get<ModelList>("/api/models");
}

export function createModel(body: ModelInputBody): Promise<{ model: ModelConfigSafe }> {
  return api.post<{ model: ModelConfigSafe }>("/api/models", body);
}

export function patchModel(
  id: string,
  body: Record<string, unknown>
): Promise<{ model: ModelConfigSafe }> {
  return api.patch<{ model: ModelConfigSafe }>(`/api/models/${id}`, body);
}

export function removeModel(id: string): Promise<{ ok: boolean }> {
  return api.del<{ ok: boolean }>(`/api/models/${id}`);
}

/** 已保存模型测试：服务端会把测试结果写回 lastTestOk / lastTestedAt。 */
export function testModel(id: string): Promise<ModelTestResult> {
  return api.post<ModelTestResult>("/api/models/test", { id });
}

/** 未保存草稿测试：只返回本次测试结果，不落库。 */
export function testModelDraft(body: {
  baseUrl: string;
  apiKey?: string;
  chatModel: string;
}): Promise<ModelTestResult> {
  return api.post<ModelTestResult>("/api/models/test", body);
}

/** 拉取上游 /models 列表（服务端经 SSRF 校验与手动重定向检查）。 */
export function fetchModelList(body: {
  baseUrl: string;
  apiKey?: string;
}): Promise<FetchedModelsResult> {
  return api.post<FetchedModelsResult>("/api/models/fetch-list", body);
}
