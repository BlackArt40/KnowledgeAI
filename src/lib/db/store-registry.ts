// ---------------------------------------------------------------------------
// Global state registry: every `globalThis.__KAI_*` slot in `src/`.
//
// Categories:
//   - "db"      : hydrated from PostgreSQL on boot + write-through persisted;
//                 survives a restart (empty shape must come from store-factories
//                 when one exists).
//   - "memory"  : domain data held only in process memory; LOST on restart by
//                 design (ephemeral features such as share links, upload
//                 sessions, lockout counters, collab Y.Docs).
//   - "process" : runtime infrastructure (locks, caches, rings, queues, buses);
//                 not user data and meaningless across restarts.
//
// `store-registry.test.ts` scans `src/` and fails if a `__KAI_*` slot is used
// without an entry here, or if a persistent entry lacks hydrate/persist info.
// Keep this file free of domain-store imports (only pure factories), so it can
// be imported from tests/docs without creating module cycles.
// ---------------------------------------------------------------------------
import {
  createEmptyAdminStore,
  createEmptyAgentStore,
  createEmptyApiKeyStore,
  createEmptyAuthStore,
  createEmptyBillingStore,
  createEmptyChatStore,
  createEmptyKbStore,
  createEmptyKgStore,
  createEmptyModelStore,
  createEmptyNotificationStore,
  createEmptySecurityStore,
  createEmptyTeamStore,
  createEmptyUploadStore,
  createEmptyWebhookStore,
  createEmptyWorkspaceStore,
} from "./store-factories";

export type StorePersistence = "db" | "memory" | "process";

export interface GlobalStoreEntry {
  key: string;
  persistence: StorePersistence;
  /** Owning source file (workspace-relative). */
  owner: string;
  domain: string;
  /** Empty-shape factory from ./store-factories (persistent stores). */
  emptyFactory?: () => unknown;
  /** Seed module, if the demo/memory store seeds data. */
  seed?: string;
  /** Boot hydration / single-row reload functions. */
  hydrate?: string;
  /** Write-through persistence functions. */
  persist?: string;
  /** Why memory-only / what is lost on restart / other caveats. */
  note?: string;
}

export const GLOBAL_STORE_REGISTRY: readonly GlobalStoreEntry[] = [
  // ── db-backed domain stores ──────────────────────────────────────────
  {
    key: "__KAI_USER_STORE__", persistence: "db", owner: "src/lib/auth/store.ts",
    domain: "auth", emptyFactory: createEmptyAuthStore, seed: "src/lib/seed/users.ts",
    hydrate: "hydrateUser (src/lib/db/hydrate/identity.ts)",
    persist: "persistUser (src/lib/db/persist/identity.ts)",
  },
  {
    key: "__KAI_SECURITY_STORE__", persistence: "db", owner: "src/lib/security/store.ts",
    domain: "security", emptyFactory: createEmptySecurityStore, seed: "src/lib/seed/security.ts",
    hydrate: "hydrateSecurityStates",
    persist: "persistSecurityState",
  },
  {
    key: "__KAI_KB_STORE__", persistence: "db", owner: "src/lib/kb/state.ts",
    domain: "kb", emptyFactory: createEmptyKbStore, seed: "src/lib/kb/seed.ts",
    hydrate: "hydrateKb / hydrateDoc",
    persist: "persistKb / persistDoc / persistDocs",
  },
  {
    key: "__KAI_CHAT_STORE__", persistence: "db", owner: "src/lib/chat/store.ts",
    domain: "chat", emptyFactory: createEmptyChatStore,
    hydrate: "hydrateConversations",
    persist: "persistConversation / persistMessage / persistMessageFeedback",
  },
  {
    key: "__KAI_AGENT_STORE__", persistence: "db", owner: "src/lib/agent/store.ts",
    domain: "agent", emptyFactory: createEmptyAgentStore,
    hydrate: "hydrateTask",
    persist: "persistTask",
  },
  {
    key: "__KAI_APIKEY_STORE__", persistence: "db", owner: "src/lib/api-keys/store.ts",
    domain: "api-keys", emptyFactory: createEmptyApiKeyStore,
    hydrate: "hydrateApiKeys",
    persist: "persistApiKey",
  },
  {
    key: "__KAI_BILLING_STORE__", persistence: "db", owner: "src/lib/billing/store.ts",
    domain: "billing", emptyFactory: createEmptyBillingStore, seed: "src/lib/seed/billing.ts",
    hydrate: "hydrateBilling",
    persist: "persistSubscription / persistInvoice / persistOrder",
  },
  {
    key: "__KAI_TEAM_STORE__", persistence: "db", owner: "src/lib/team/store.ts",
    domain: "team", emptyFactory: createEmptyTeamStore, seed: "src/lib/seed/team.ts + src/lib/seed/kb-data.ts",
    hydrate: "hydrateTeam",
    persist: "persistTeam / persistTeamMember / persistAuditEntry",
  },
  {
    key: "__KAI_NOTIF_STORE__", persistence: "db", owner: "src/lib/notifications/store.ts",
    domain: "notifications", emptyFactory: createEmptyNotificationStore, seed: "src/lib/seed/notifications.ts",
    hydrate: "hydrateNotifications",
    persist: "persistNotification / persistNotificationPrefs",
  },
  {
    key: "__KAI_ADMIN_STORE__", persistence: "db", owner: "src/lib/config/store.ts",
    domain: "config", emptyFactory: createEmptyAdminStore,
    hydrate: "hydrateSystemConfig",
    persist: "persistSystemConfig",
  },
  {
    key: "__KAI_MODEL_STORE__", persistence: "db", owner: "src/lib/models/store.ts",
    domain: "models", emptyFactory: createEmptyModelStore,
    hydrate: "hydrateModelConfigs",
    persist: "persistModelConfig",
  },
  {
    key: "__KAI_WORKSPACE_STORE__", persistence: "db", owner: "src/lib/workspace/store.ts",
    domain: "workspace", emptyFactory: createEmptyWorkspaceStore, seed: "src/lib/seed/workspace.ts",
    hydrate: "hydrateWorkspace",
    persist: "persistWorkspace",
  },
  {
    key: "__KAI_WEBHOOK_STORE__", persistence: "db", owner: "src/lib/webhooks/store.ts",
    domain: "webhooks", emptyFactory: createEmptyWebhookStore,
    hydrate: "hydrateWebhookSubscriptions",
    persist: "persistWebhookSubscription",
  },
  {
    key: "__KAI_BOT_STORE__", persistence: "db", owner: "src/lib/integrations/bots.ts",
    domain: "integrations", hydrate: "hydrateBotIntegrations",
    persist: "persistBotIntegration",
    note: "Shape { bots, plaintextTokens } is created inline in integrations/bots.ts (no store-factories entry).",
  },
  {
    key: "__KAI_GRAPH_STORE__", persistence: "db", owner: "src/lib/knowledge-graph/store.ts",
    domain: "knowledge-graph", emptyFactory: createEmptyKgStore,
    hydrate: "hydrateKnowledgeGraph",
    persist: "persistEntity / persistRelation",
  },
  {
    key: "__KAI_AUDIT_STORE__", persistence: "db", owner: "src/lib/security/audit.ts",
    domain: "security", hydrate: "hydrateAudit",
    persist: "persistAuditEvent",
    note: "Append-only HMAC hash chain; array shape created inline.",
  },
  {
    key: "__KAI_INVITE_SEATS__", persistence: "db", owner: "src/lib/team/invite-seats.ts",
    domain: "team", hydrate: "hydrateInviteReservations",
    persist: "persistInviteReservation / deleteInviteReservation",
    note: "Pending-invite seat reservations; Map shape created inline.",
  },
  {
    key: "__KAI_WS_USAGE_STORE__", persistence: "db", owner: "src/lib/billing/store.ts",
    domain: "billing", hydrate: "hydrateWorkspaceUsage (called by hydrateUsage)",
    persist: "bumpWorkspaceUsage / bumpUserUsage",
    note: "Current-month workspace/user counters; DB rows (UsageDaily / UserUsageDaily) are the durable source.",
  },

  // ── memory-only domain state (lost on restart by design) ─────────────
  {
    key: "__KAI_KB_SHARE_STORE__", persistence: "memory", owner: "src/lib/kb/kb-share.ts",
    domain: "share", note: "KB public share links have no Prisma table: tokens vanish on restart.",
  },
  {
    key: "__KAI_DOC_SHARE_STORE__", persistence: "memory", owner: "src/lib/kb/doc-share.ts",
    domain: "share", note: "Document share links have no Prisma table: tokens vanish on restart.",
  },
  {
    key: "__KAI_UPLOAD_STORE__", persistence: "memory", owner: "src/lib/upload/store.ts",
    domain: "upload", emptyFactory: createEmptyUploadStore,
    note: "Chunked upload sessions expire after 2h and are not persisted.",
  },
  {
    key: "__KAI_COLLAB_STATE__", persistence: "memory", owner: "src/lib/collab/y-state.ts",
    domain: "collab", note: "Per-document Y.Doc cache; durable state is the markdown snapshot stored on KbDocument.content.",
  },
  {
    key: "__KAI_STRIPE_SEEN__", persistence: "memory", owner: "src/app/api/billing/webhook/route.ts",
    domain: "billing", note: "Stripe webhook replay-dedupe ids (ring buffer); rebuilt after restart.",
  },
  {
    key: "__KAI_USAGE_ALERT_STORE__", persistence: "memory", owner: "src/lib/billing/store.ts",
    domain: "billing", note: "usage.alert once-per-crossing dedupe map.",
  },
  {
    key: "__KAI_LOGIN_LOCKOUT__", persistence: "memory", owner: "src/lib/auth/store.ts",
    domain: "auth", note: "Login failure/lockout counters; single-instance by design.",
  },
  {
    key: "__KAI_2FA_LOCKOUT__", persistence: "memory", owner: "src/lib/security/store.ts",
    domain: "security", note: "2FA verification failure lockout counters; single-instance by design.",
  },
  {
    key: "__KAI_AUDIT_TRUNCATED__", persistence: "memory", owner: "src/lib/security/audit.ts",
    domain: "security", note: "Flags that retention/cap pruning or the hydration window trimmed the oldest audit entries; rebuilt from DB by hydrateAudit.",
  },

  // ── process / runtime infrastructure (not user data) ─────────────────
  { key: "__KAI_HYDRATE_STATE__", persistence: "process", owner: "src/lib/db/hydrate.ts", domain: "db", note: "One-time boot hydration latch + in-flight promise." },
  { key: "__KAI_QUEUE_INSTANCE__", persistence: "process", owner: "src/lib/queue/index.ts", domain: "queue", note: "HMR-safe queue singleton." },
  { key: "__KAI_REALTIME_BUS__", persistence: "process", owner: "src/lib/realtime/bus.ts", domain: "realtime", note: "In-process SSE pub/sub bus." },
  { key: "__KAI_REALTIME_REGISTRIES__", persistence: "process", owner: "src/lib/realtime/connections.ts", domain: "realtime", note: "SSE connection/viewer counters." },
  { key: "__KAI_REVOKED_JTI__", persistence: "process", owner: "src/lib/jti-blacklist.ts", domain: "auth", note: "JWT jti revocation cache (Redis-backed when configured; local fallback)." },
  { key: "__KAI_JTI_DEGRADE__", persistence: "process", owner: "src/lib/jti-blacklist.ts", domain: "auth", note: "Degradation counters for the JWT revocation store." },
  { key: "__KAI_RATELIMIT_DEGRADE__", persistence: "process", owner: "src/lib/rate-limit.ts", domain: "rate-limit", note: "Redis rate-limiter degradation counters." },
  { key: "__KAI_RATE_STATS__", persistence: "process", owner: "src/lib/rate-limit.ts", domain: "rate-limit", note: "Live rate-limit stats ring for admin dashboard." },
  { key: "__KAI_RATE_RECENT__", persistence: "process", owner: "src/lib/rate-limit.ts", domain: "rate-limit", note: "Recent 429/limit events ring." },
  { key: "__KAI_LOG_STORE__", persistence: "process", owner: "src/lib/observability/log.ts", domain: "observability", note: "Recent log-lines ring (in-process)." },
  { key: "__KAI_LOG_INTERVAL__", persistence: "process", owner: "src/lib/observability/log.ts", domain: "observability", note: "Loki batch flush timer state." },
  { key: "__KAI_OBS_STORE__", persistence: "process", owner: "src/lib/observability/metrics.ts", domain: "observability", note: "In-memory SLI metrics ring." },
  { key: "__KAI_TRACE_STORE__", persistence: "process", owner: "src/lib/observability/trace.ts", domain: "observability", note: "In-memory trace span ring." },
  { key: "__KAI_ERROR_STORE__", persistence: "process", owner: "src/lib/observability/errors.ts", domain: "observability", note: "In-memory error ring." },
  { key: "__KAI_DB_RETRY_STATS__", persistence: "process", owner: "src/lib/db/retry.ts", domain: "db", note: "Write-through retry counters for /api/health/ready." },
  { key: "__KAI_DOC_REFRESH__", persistence: "process", owner: "src/lib/db/hydrate/refresh.ts", domain: "db", note: "Per-doc stale-refresh backoff map." },
  { key: "__KAI_HEALTH_STATE__", persistence: "process", owner: "src/lib/health/readiness.ts", domain: "health", note: "Readiness alert state machine (degradedSince / dedupe)." },
  { key: "__KAI_BM25__", persistence: "process", owner: "src/lib/rag/bm25.ts", domain: "rag", note: "Per-KB keyword index cache (rebuildable from documents)." },
  { key: "__KAI_BM25_DOCS__", persistence: "process", owner: "src/lib/rag/bm25.ts", domain: "rag", note: "Per-KB indexed doc/chunk counts for BM25." },
  { key: "__KAI_VS__", persistence: "process", owner: "src/lib/rag/vector-index-memory.ts", domain: "rag", note: "In-memory vector index (pgvector when VECTOR_STORE=pgvector)." },
  { key: "__KAI_PARENT_MAP__", persistence: "process", owner: "src/lib/rag/indexer.ts", domain: "rag", note: "Parent-chunk lookup cache for retrieval." },
  { key: "__KAI_KB_EMBED_SPACE__", persistence: "process", owner: "src/lib/rag/vector-index.ts", domain: "rag", note: "Per-KB embedding space (dim/model) metadata." },
];

export const GLOBAL_STORE_KEYS: ReadonlySet<string> = new Set(
  GLOBAL_STORE_REGISTRY.map((entry) => entry.key)
);
