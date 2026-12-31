// ---------------------------------------------------------------------------
// Model Config Store - per-user external LLM provider configurations.
// 🔌 Production: replace globalThis store with encrypted DB rows (Prisma)
//    scoped by userId.
// ---------------------------------------------------------------------------

import type { ModelConfig, ModelConfigSafe, ProviderPreset, ProviderId } from "./types";
import { deleteModelConfigFromDb, persistModelConfig } from "@/lib/db/persist";
import { getDb, isDbEnabled } from "@/lib/db/prisma";
import { log } from "@/lib/observability/log";
import { uid } from "@/lib/ids";
import { mapModelConfigRow } from "@/lib/db/model-config-row";

// ── Provider presets ────────────────────────────────────────────────────

// 推荐模型以各平台官方文档当前在售 Model ID 为准（2026-12-26 核对）：
// - DeepSeek：deepseek-flash = V4.1-Flash-1214，deepseek-v4-pro = V4-Pro（官方价格表仅列这两项）
// - Moonshot：kimi-k3.1-pro 系列与 kimi-k3（moonshot-v1 全系及 kimi-k2.5 已下线）
// - 通义千问 / 智谱：qwen4-max、qwen4-35b-a3b 与 glm-5.4、glm-5.3-flash（均取自官方 Model Code）
export const PROVIDERS: ProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    docsUrl: "https://platform.deepseek.com/api_keys",
    needsKey: true,
    keyPlaceholder: "sk-...",
    chatModels: ["deepseek-flash", "deepseek-v4-pro"],
    embeddingModels: [],
    keyHint: "在 platform.deepseek.com 创建 API Key；deepseek-flash 即最新 V4.1-Flash（支持视觉与思考切换），deepseek-v4-pro 为 V4 Pro 旗舰",
  },
  {
    id: "moonshot",
    name: "Moonshot (Kimi)",
    baseUrl: "https://api.moonshot.cn/v1",
    docsUrl: "https://platform.moonshot.cn/console/api-keys",
    needsKey: true,
    keyPlaceholder: "sk-...",
    chatModels: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3"],
    embeddingModels: [],
    keyHint: "在 platform.moonshot.cn 创建 API Key；K3.1 Pro 为最新旗舰（1M 上下文、原生视觉，默认开启思考），Highspeed 版速度约快 2~3 倍",
  },
  {
    id: "qwen",
    name: "通义千问 (阿里云百炼)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    docsUrl: "https://bailian.console.aliyun.com/",
    needsKey: true,
    keyPlaceholder: "sk-...",
    chatModels: ["qwen4-max", "qwen4-35b-a3b", "qwen3.8-max", "qwen3.8-flash"],
    embeddingModels: [],
    keyHint: "在阿里云百炼控制台创建 API Key（默认华北2 北京地域端点；海外地域请改用对应地域域名）",
  },
  {
    id: "zhipu",
    name: "智谱 GLM (BigModel)",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    docsUrl: "https://docs.bigmodel.cn/cn/guide/start/quick-start",
    needsKey: true,
    keyPlaceholder: "id.secret",
    chatModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.3-flashx"],
    embeddingModels: [],
    keyHint: "在智谱开放平台创建 API Key（格式 id.secret）；glm-5.4 为最新旗舰（1M 上下文），Flash 为高性价比多模态版",
  },
  {
    id: "siliconflow",
    name: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    docsUrl: "https://cloud.siliconflow.cn/account/ak",
    needsKey: true,
    keyPlaceholder: "sk-...",
    chatModels: [
      "deepseek-ai/DeepSeek-V4.1-Flash",
      "zai-org/GLM-5.3",
      "zai-org/GLM-5.3-Flash",
      "Qwen/Qwen3.8-27B",
    ],
    embeddingModels: ["BAAI/bge-m3"],
    keyHint: "在 cloud.siliconflow.cn 创建 API Key；一个 Key 可调多家最新开源模型（模型 ID 含组织前缀，区分大小写）",
  },
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    docsUrl: "https://platform.openai.com/api-keys",
    needsKey: true,
    keyPlaceholder: "sk-...",
    chatModels: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"],
    embeddingModels: ["text-embedding-3-small", "text-embedding-3-large"],
    keyHint: "在 platform.openai.com 创建 API Key",
  },
  {
    id: "ollama",
    name: "Ollama (本地)",
    baseUrl: "http://localhost:11434/v1",
    docsUrl: "https://ollama.com/download",
    needsKey: false,
    keyPlaceholder: "ollama（留空即可）",
    chatModels: ["qwen3.8:27b", "qwen3.5:9b", "qwen4"],
    embeddingModels: ["nomic-embed-text"],
    keyHint: "本地运行无需 Key；qwen4 与 27B 模型建议 ≥24GB 显存（或 32GB+ 统一内存），小显存可选 qwen3.5:9b（需管理员开启 LLM_ALLOW_PRIVATE_BASE_URL=true）",
  },
  {
    id: "custom",
    name: "自定义 (OpenAI 兼容)",
    baseUrl: "",
    docsUrl: "",
    needsKey: true,
    keyPlaceholder: "sk-...",
    chatModels: [],
    embeddingModels: [],
    keyHint: "填写任意 OpenAI 兼容端点（vLLM / LM Studio / 自托管网关等）",
  },
];

export function getProvider(id: ProviderId): ProviderPreset | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

// ── Per-user store ───────────────────────────────────────────────────────
// Outer map: userId -> (inner map: modelId -> ModelConfig)

import { createEmptyModelStore } from "@/lib/db/store-factories";

type Store = Map<string, Map<string, ModelConfig>>;
const g = globalThis as unknown as { __KAI_MODEL_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_MODEL_STORE__) g.__KAI_MODEL_STORE__ = createEmptyModelStore();
  return g.__KAI_MODEL_STORE__;
}

/** Get or create the inner map for a user. */
function userModels(userId: string): Map<string, ModelConfig> {
  const s = store();
  let m = s.get(userId);
  if (!m) {
    m = new Map();
    s.set(userId, m);
  }
  return m;
}

// Per-user DB refresh cache for processes that never run boot hydration
// (standalone worker.ts). Keyed by Store instance via WeakMap so resetting
// __KAI_MODEL_STORE__ in tests never reuses stale timestamps. Module-local only
// (no new __KAI_* global slot).
interface ModelRefreshState {
  loadedAt: number;
  rev: number;
  failedAt: number;
}

const USER_MODELS_TTL_MS = 10_000;
const USER_MODELS_FAIL_COOLDOWN_MS = 2_000;
const dbRefreshStates = new WeakMap<Store, Map<string, ModelRefreshState>>();
const dbLoadsInFlight = new Map<string, { store: Store; promise: Promise<void> }>();

function refreshStatesFor(s: Store): Map<string, ModelRefreshState> {
  let m = dbRefreshStates.get(s);
  if (!m) {
    m = new Map();
    dbRefreshStates.set(s, m);
  }
  return m;
}

function markLocalWrite(userId: string): void {
  const states = refreshStatesFor(store());
  const prev = states.get(userId);
  states.set(userId, {
    loadedAt: Date.now(),
    rev: (prev?.rev ?? 0) + 1,
    failedAt: prev?.failedAt ?? 0,
  });
}

/** Ensure a user's model configs are fresh enough for LLM resolution.
 *  - Demo mode (`DATABASE_URL` unset): no-op; never clobbers local demo models.
 *  - Fresh within `ttlMs`: cache hit, no DB query.
 *  - Concurrent callers for the same user share one in-flight `findMany`.
 *  - DB error: keeps stale cached configs (cold cache → env fallback) and
 *    applies a short failure cooldown to avoid hammering a struggling DB.
 */
export async function ensureUserModelsFresh(
  userId: string,
  ttlMs = USER_MODELS_TTL_MS
): Promise<void> {
  if (!isDbEnabled()) return;
  const s = store();
  const states = refreshStatesFor(s);
  const prev = states.get(userId);
  const now = Date.now();
  if (prev && now - prev.loadedAt < ttlMs) return;
  if (prev?.failedAt && now - prev.failedAt < USER_MODELS_FAIL_COOLDOWN_MS) return;

  const inflight = dbLoadsInFlight.get(userId);
  if (inflight && inflight.store === s) return inflight.promise;

  const revAtStart = prev?.rev ?? 0;
  const run = async (): Promise<void> => {
    try {
      const db = await getDb();
      if (!db) throw new Error("[models] DATABASE_URL is set but Prisma client is unavailable");
      const rows = await db.modelConfig.findMany({ where: { userId } });
      const cur = states.get(userId);
      // A local CRUD write happened while findMany was in flight; its
      // fire-and-forget persist may still be committing, so don't overwrite it.
      if ((cur?.rev ?? 0) !== revAtStart) return;
      const next = new Map<string, ModelConfig>();
      for (const r of rows) next.set(r.id, mapModelConfigRow(r));
      s.set(userId, next);
      states.set(userId, { loadedAt: Date.now(), rev: cur?.rev ?? 0, failedAt: 0 });
    } catch (err) {
      const cur = states.get(userId);
      states.set(userId, {
        loadedAt: cur?.loadedAt ?? 0,
        rev: cur?.rev ?? 0,
        failedAt: Date.now(),
      });
      log.warn({ err, userId }, "[models] 从 DB 刷新用户模型配置失败，保留当前缓存");
    }
  };
  const tracked = run().finally(() => {
    const entry = dbLoadsInFlight.get(userId);
    if (entry && entry.store === s && entry.promise === tracked) {
      dbLoadsInFlight.delete(userId);
    }
  });
  dbLoadsInFlight.set(userId, { store: s, promise: tracked });
  return tracked;
}

function maskKey(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "•".repeat(key.length);
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function sanitize(m: ModelConfig): ModelConfigSafe {
  const { apiKey, ...rest } = m;
  return { ...rest, apiKeyMasked: maskKey(apiKey), hasKey: !!apiKey };
}

// ── CRUD (all scoped by userId) ──────────────────────────────────────────

function listModels(userId: string): ModelConfig[] {
  return [...userModels(userId).values()].sort((a, b) => a.createdAt - b.createdAt);
}

export function listModelsSafe(userId: string): ModelConfigSafe[] {
  return listModels(userId).map(sanitize);
}

export function getModel(userId: string, id: string): ModelConfig | null {
  return userModels(userId).get(id) ?? null;
}

export interface CreateModelInput {
  name: string;
  provider: ProviderId;
  apiKey?: string;
  baseUrl: string;
  chatModel: string;
  embeddingModel?: string;
}

export function createModel(
  userId: string,
  input: CreateModelInput
): ModelConfig | { error: string } {
  const preset = getProvider(input.provider);
  const providerName = preset?.name ?? input.provider;
  const name = input.name.trim() || `${providerName} · ${input.chatModel}`;

  if (!input.baseUrl.trim()) return { error: "Base URL 不能为空" };
  if (!input.chatModel.trim()) return { error: "对话模型不能为空" };
  if (preset?.needsKey && !input.apiKey?.trim()) {
    return { error: "该提供商需要 API Key" };
  }

  const m: ModelConfig = {
    id: uid("mdl"),
    userId,
    name,
    provider: input.provider,
    providerName,
    apiKey: input.apiKey?.trim() ?? "",
    baseUrl: input.baseUrl.trim().replace(/\/$/, ""),
    chatModel: input.chatModel.trim(),
    embeddingModel: input.embeddingModel?.trim() ?? "",
    enabled: false,
    isDefault: false,
    lastTestedAt: null,
    lastTestOk: null,
    createdAt: Date.now(),
  };
  userModels(userId).set(m.id, m);
  markLocalWrite(userId);
  // Write-through so the user's provider config and API key survive restarts.
  void persistModelConfig(m);
  return m;
}

export interface UpdateModelInput {
  name?: string;
  apiKey?: string;
  baseUrl?: string;
  chatModel?: string;
  embeddingModel?: string;
  enabled?: boolean;
  isDefault?: boolean;
}

export function updateModel(
  userId: string,
  id: string,
  patch: UpdateModelInput
): ModelConfig | { error: string } {
  const models = userModels(userId);
  const m = models.get(id);
  if (!m) return { error: "模型配置不存在" };

  if (patch.name !== undefined) m.name = patch.name.trim() || m.name;
  if (patch.apiKey !== undefined) m.apiKey = patch.apiKey.trim();
  if (patch.baseUrl !== undefined) m.baseUrl = patch.baseUrl.trim().replace(/\/$/, "");
  if (patch.chatModel !== undefined) m.chatModel = patch.chatModel.trim();
  if (patch.embeddingModel !== undefined) m.embeddingModel = patch.embeddingModel.trim();
  if (patch.enabled !== undefined) m.enabled = patch.enabled;

  if (patch.isDefault) {
    for (const other of models.values()) {
      if (other.id !== id) other.isDefault = false;
    }
    m.isDefault = true;
    m.enabled = true;
  }

  models.set(id, m);
  markLocalWrite(userId);
  void persistModelConfig(m);
  return m;
}

/** Delete a model config. DB first; throws on failure so the model stays
 *  in memory (retryable) instead of resurrecting after restart. */
export async function deleteModel(userId: string, id: string): Promise<boolean> {
  const models = userModels(userId);
  if (!models.has(id)) return false;
  const persisted = await deleteModelConfigFromDb(id);
  if (persisted === false) throw new Error(`deleteModel: DB delete failed for ${id}`);
  const deleted = models.delete(id);
  if (deleted) markLocalWrite(userId);
  return deleted;
}

export function setTestResult(userId: string, id: string, ok: boolean) {
  const m = userModels(userId).get(id);
  if (!m) return;
  m.lastTestedAt = Date.now();
  m.lastTestOk = ok;
  markLocalWrite(userId);
  void persistModelConfig(m);
}

/** The active model config for a user.
 *  Priority: default+enabled > first enabled > null (env fallback). */
export function getActiveModelForUser(userId: string): ModelConfig | null {
  const models = listModels(userId);
  const def = models.find((m) => m.isDefault && m.enabled);
  if (def) return def;
  return models.find((m) => m.enabled) ?? null;
}
