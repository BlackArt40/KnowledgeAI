// System config store (global admin config). Extracted from admin/store.ts
// (P1-3) so security (2FA required-roles) and other modules can read config
// without statically depending on the whole admin module — that dependency
// was one of the edges keeping `admin` inside the lib module cycle.
//
// This module is intentionally dependency-free at runtime (types only); DB
// persistence stays in admin/store's `updateConfig` wrapper.
import type { SystemConfig } from "@kai/shared/admin/types";

/** Fresh default system config (env-derived values read at call time). */
export function defaultSystemConfig(): SystemConfig {
  return {
    defaultModel: "gpt-4o",
    embeddingModel: "bge-m3",
    rateLimitPerMin: parseInt(process.env.RATE_LIMIT_PER_MIN || "200", 10),
    maxUploadMb: 50,
    maintenanceMode: false,
    allowSignup: true,
    required2FARoles: [],
  };
}

type Store = { config: SystemConfig };
// Same global key as before the extraction: hydrate.ts, rate-limit.ts and
// tests reset/inspect `__KAI_ADMIN_STORE__.config` directly.
const g = globalThis as unknown as { __KAI_ADMIN_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_ADMIN_STORE__) {
    g.__KAI_ADMIN_STORE__ = { config: defaultSystemConfig() };
  }
  return g.__KAI_ADMIN_STORE__;
}

export function getConfig(): SystemConfig {
  return store().config;
}

/** Patch config in memory. Persistence is the caller's responsibility (see
 *  admin/store.ts `updateConfig`, which also writes through to the DB). */
export function setConfig(patch: Partial<SystemConfig>): SystemConfig {
  const s = store();
  s.config = { ...s.config, ...patch };
  return s.config;
}
