// Hydration entrypoint/state machine; domain loaders live in ./hydrate/*.
//
// P1-2: explicit `idle | running | ready | failed` state machine shared on
// globalThis (`__KAI_HYDRATE_STATE__`) so the Next proxy bundle and Route
// Handler bundle see the SAME single-flight state. Startup prewarms in the
// background (instrumentation-node.ts); readiness/proxy gate business traffic
// on `status === "ready"` (DB mode). Failures NEVER resolve silently: explicit
// awaiters get a rejected promise, partial stores are reset to empty factories,
// and background kicks only retry after HYDRATE_RETRY_BACKOFF_MS.

import { getDb, isDbEnabled } from "./prisma";
import { log } from "@/lib/observability/log";
import { recordHydrate } from "@/lib/observability/metrics";
import {
  createEmptyAdminStore, createEmptyAgentStore, createEmptyApiKeyStore,
  createEmptyAuthStore, createEmptyUsageStore, createEmptyChatStore,
  createEmptyKbStore, createEmptyKgStore, createEmptyModelStore,
  createEmptyNotificationStore, createEmptySecurityStore, createEmptyTeamStore,
  createEmptyWebhookStore, createEmptyWorkspaceMemberStore, createEmptyWorkspaceStore,
} from "./store-factories";
import { deleteGlobalSlot, getGlobalSlot, setGlobalSlot } from "./global-slot";
import { fetchAllByKeyset, hydrateConcurrency, hydrateIndexConcurrency, hydrateRetryBackoffMs, runPool } from "./hydrate/paginate";
import {
  hydrateSecurityStates, hydrateUser, hydrateKb, hydrateDoc, hydrateTask,
} from "./hydrate/identity";
import {
  hydrateConversations, hydrateModelConfigs, hydrateAudit,
  hydrateNotifications, hydrateUsage,
} from "./hydrate/feeds";
import { hydrateTeam, hydrateWorkspace, hydrateWorkspaceMembers } from "./hydrate/admin-team";
import {
  hydrateWebhookSubscriptions, hydrateSystemConfig,
  hydrateKnowledgeGraph, hydrateApiKeys,
} from "./hydrate/admin-integrations";
import { hydrateInviteReservations } from "./hydrate/admin-billing";

export * from "./hydrate/load";

type HydrationStatus = "idle" | "running" | "ready" | "failed";

interface HydrationState {
  status: HydrationStatus;
  inFlight: Promise<void> | null;
  attempt: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  lastError: string | null;
  nextRetryAt: number;
  counts: Record<string, number>;
}

function createInitialState(): HydrationState {
  return {
    status: "idle",
    inFlight: null,
    attempt: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    lastError: null,
    nextRetryAt: 0,
    counts: {},
  };
}

function hydrationState(): HydrationState {
  // Also tolerates tests that pre-set `{ hydrated, hydrating }` (legacy shape).
  const existing = getGlobalSlot<Partial<HydrationState> & { hydrated?: boolean }>("__KAI_HYDRATE_STATE__");
  if (existing && (existing.status === "idle" || existing.status === "running" || existing.status === "ready" || existing.status === "failed")) {
    return existing as HydrationState;
  }
  const state = createInitialState();
  if (existing?.hydrated) state.status = "ready";
  setGlobalSlot("__KAI_HYDRATE_STATE__", state);
  return state;
}

/** Domain store slots rebuilt on ensureStores / failure reset. */
function storeFactories(): Array<[string, () => unknown]> {
  return [
    ["__KAI_USER_STORE__", createEmptyAuthStore],
    ["__KAI_SECURITY_STORE__", createEmptySecurityStore],
    ["__KAI_KB_STORE__", createEmptyKbStore],
    ["__KAI_CHAT_STORE__", createEmptyChatStore],
    ["__KAI_AGENT_STORE__", createEmptyAgentStore],
    ["__KAI_MODEL_STORE__", createEmptyModelStore],
    ["__KAI_NOTIF_STORE__", createEmptyNotificationStore],
    ["__KAI_TEAM_STORE__", createEmptyTeamStore],
    ["__KAI_WORKSPACE_STORE__", createEmptyWorkspaceStore],
    ["__KAI_WORKSPACE_MEMBER_STORE__", createEmptyWorkspaceMemberStore],
    ["__KAI_WEBHOOK_STORE__", createEmptyWebhookStore],
    ["__KAI_GRAPH_STORE__", createEmptyKgStore],
    ["__KAI_ADMIN_STORE__", createEmptyAdminStore],
    ["__KAI_APIKEY_STORE__", createEmptyApiKeyStore],
    ["__KAI_USAGE_STORE__", createEmptyUsageStore],
  ];
}

/**
 * Create every in-memory store before hydration writes into it. Store modules
 * initialize their globalThis singleton lazily on first access, while
 * hydration runs concurrently with startup prewarm / request probes.
 */
function ensureStores(): void {
  if (!getGlobalSlot("__KAI_USER_STORE__")) setGlobalSlot("__KAI_USER_STORE__", createEmptyAuthStore());
  if (!getGlobalSlot("__KAI_SECURITY_STORE__")) setGlobalSlot("__KAI_SECURITY_STORE__", createEmptySecurityStore());
  if (!getGlobalSlot("__KAI_KB_STORE__")) setGlobalSlot("__KAI_KB_STORE__", createEmptyKbStore());
  if (!getGlobalSlot("__KAI_CHAT_STORE__")) setGlobalSlot("__KAI_CHAT_STORE__", createEmptyChatStore());
  if (!getGlobalSlot("__KAI_AGENT_STORE__")) setGlobalSlot("__KAI_AGENT_STORE__", createEmptyAgentStore());
  if (!getGlobalSlot("__KAI_MODEL_STORE__")) setGlobalSlot("__KAI_MODEL_STORE__", createEmptyModelStore());
  if (!getGlobalSlot("__KAI_NOTIF_STORE__")) setGlobalSlot("__KAI_NOTIF_STORE__", createEmptyNotificationStore());
  if (!getGlobalSlot("__KAI_TEAM_STORE__")) setGlobalSlot("__KAI_TEAM_STORE__", createEmptyTeamStore());
  if (!getGlobalSlot("__KAI_WORKSPACE_STORE__")) setGlobalSlot("__KAI_WORKSPACE_STORE__", createEmptyWorkspaceStore());
  if (!getGlobalSlot("__KAI_WORKSPACE_MEMBER_STORE__")) setGlobalSlot("__KAI_WORKSPACE_MEMBER_STORE__", createEmptyWorkspaceMemberStore());
  if (!getGlobalSlot("__KAI_WEBHOOK_STORE__")) setGlobalSlot("__KAI_WEBHOOK_STORE__", createEmptyWebhookStore());
  if (!getGlobalSlot("__KAI_GRAPH_STORE__")) setGlobalSlot("__KAI_GRAPH_STORE__", createEmptyKgStore());
  if (!getGlobalSlot("__KAI_ADMIN_STORE__")) setGlobalSlot("__KAI_ADMIN_STORE__", createEmptyAdminStore());
  if (!getGlobalSlot("__KAI_APIKEY_STORE__")) setGlobalSlot("__KAI_APIKEY_STORE__", createEmptyApiKeyStore());
  if (!getGlobalSlot("__KAI_USAGE_STORE__")) setGlobalSlot("__KAI_USAGE_STORE__", createEmptyUsageStore());
  if (!getGlobalSlot("__KAI_INVITE_SEATS__")) setGlobalSlot("__KAI_INVITE_SEATS__", new Map());
}

/** Clear partially-hydrated memory + RAG indexes after a failed attempt. */
function resetPartialStores(): void {
  for (const [key, factory] of storeFactories()) {
    setGlobalSlot(key, factory());
  }
  setGlobalSlot("__KAI_AUDIT_STORE__", []);
  setGlobalSlot("__KAI_INVITE_SEATS__", new Map());
  for (const key of ["__KAI_BM25__", "__KAI_BM25_DOCS__", "__KAI_VS__", "__KAI_KB_EMBED_SPACE__"]) {
    deleteGlobalSlot(key);
  }
}

/** Block demo seed() paths now that DB rows are authoritative. */
function markSeeded(): void {
  const g = globalThis as Record<string, unknown>;
  const userStore = g.__KAI_USER_STORE__ as { seeded?: boolean } | undefined;
  if (userStore) userStore.seeded = true;
  const kbStore = g.__KAI_KB_STORE__ as { seeded?: boolean } | undefined;
  if (kbStore) kbStore.seeded = true;
  const teamStore = g.__KAI_TEAM_STORE__ as { seeded?: boolean } | undefined;
  if (teamStore) teamStore.seeded = true;
}

/** Whether this domain store has finished loading (DB mode only). */
export function isHydrated(): boolean {
  return hydrationState().status === "ready";
}

/** Proxy / readiness gate: demo mode is always ready; DB mode requires status === "ready". */
export function isHydrationReady(): boolean {
  return !isDbEnabled() || hydrationState().status === "ready";
}

/** Read-only snapshot for `/api/health/ready` (no secrets, lastError message only). */
export function getHydrationSnapshot() {
  const s = hydrationState();
  const required = isDbEnabled();
  const now = Date.now();
  return {
    state: s.status,
    ready: !required || s.status === "ready",
    required,
    attempt: s.attempt,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
    durationMs: s.durationMs,
    retryAfterMs: s.status === "failed" && s.nextRetryAt > now ? s.nextRetryAt - now : 0,
    lastError: s.lastError,
    counts: { ...s.counts },
  };
}

/**
 * Background prewarm kick (idempotent, non-blocking).
 * No-op when DB disabled, already ready, already running, or inside retry backoff.
 */
export function startBackgroundHydration(): void {
  if (!isDbEnabled()) return;
  const state = hydrationState();
  if (state.status === "ready" || state.inFlight) return;
  if (state.status === "failed" && Date.now() < state.nextRetryAt) return;
  void hydrateFromDb().catch(() => {
    // State machine already records `failed`, metrics and logs.
  });
}

/**
 * Load all data from DB into in-memory stores (single-flight coalescing).
 * Resolves immediately in demo mode or when already `ready`; rejects on failure.
 */
export async function hydrateFromDb(): Promise<void> {
  if (!isDbEnabled()) return;
  const state = hydrationState();
  if (state.status === "ready") return;
  if (state.inFlight) return state.inFlight;
  return startAttempt(state);
}

/**
 * Explicit readiness awaiter (login / 2FA / worker / CLI): joins an in-flight
 * attempt, or starts one outside failure backoff. Rejects on failure — callers
 * MUST catch and return 503 (or abort startup), never serve half-hydrated stores.
 */
export async function ensureHydrated(): Promise<void> {
  if (!isDbEnabled()) return;
  const state = hydrationState();
  if (state.status === "ready") return;
  if (state.inFlight) return state.inFlight;
  if (state.status === "failed" && Date.now() < state.nextRetryAt) {
    throw new Error(state.lastError || "Hydration failed (in retry backoff)");
  }
  return startAttempt(state);
}

function startAttempt(state: HydrationState): Promise<void> {
  const p = runHydrationAttempt(state);
  state.inFlight = p;
  // Side-branch catch prevents unhandled rejection if a caller drops `p`,
  // without altering `p`'s rejection for explicit awaiters.
  p.catch(() => {});
  const clear = () => {
    if (state.inFlight === p) state.inFlight = null;
  };
  void p.then(clear, clear);
  return p;
}

async function runHydrationAttempt(state: HydrationState): Promise<void> {
  const startedAt = Date.now();
  state.status = "running";
  state.attempt += 1;
  state.startedAt = startedAt;
  state.finishedAt = null;
  state.durationMs = null;
  state.lastError = null;
  state.nextRetryAt = 0;

  try {
    log.info("[db] Hydrating in-memory stores from PostgreSQL (attempt %d)...", state.attempt);
    const db = await getDb();
    if (!db) {
      throw new Error("DATABASE_URL is set but Prisma client failed to initialize");
    }
    ensureStores();
    const counts: Record<string, number> = {};

    // Shared single-flight User pages: hydrateUser writes rows while collecting
    // the snapshot reused by hydrateTeam / hydrateWorkspace / hydrateWorkspaceMembers.
    let usersPromise: Promise<Awaited<ReturnType<typeof db.user.findMany>>> | null = null;
    const getUsers = () => {
      if (!usersPromise) {
        const collected: Awaited<ReturnType<typeof db.user.findMany>> = [];
        usersPromise = (async () => {
          await fetchAllByKeyset(
            (args) => db.user.findMany(args as Parameters<typeof db.user.findMany>[0]),
            {
              onBatch: (rows) => {
                for (const u of rows) {
                  hydrateUser(u);
                  collected.push(u);
                }
              },
            }
          );
          return collected;
        })();
        usersPromise.catch(() => {});
      }
      return usersPromise;
    };

    const pageCount = async <T>(
      findMany: (args: Record<string, unknown>) => Promise<T[]>,
      apply: (row: T) => void
    ): Promise<number> =>
      fetchAllByKeyset(findMany, {
        onBatch: (rows) => {
          for (const r of rows) apply(r);
        },
      });

    // Bounded parallel domain loads (pg default pool max = 10, see adapter.ts).
    const tasks: Array<() => Promise<void>> = [
      async () => { counts.users = (await getUsers()).length; },
      async () => {
        counts.kbs = await pageCount(
          (args) => db.knowledgeBase.findMany(args as Parameters<typeof db.knowledgeBase.findMany>[0]),
          (kb) => hydrateKb(kb)
        );
      },
      async () => {
        counts.docs = await pageCount(
          (args) => db.kbDocument.findMany(args as Parameters<typeof db.kbDocument.findMany>[0]),
          (d) => hydrateDoc(d)
        );
      },
      async () => {
        counts.tasks = await pageCount(
          (args) => db.agentTask.findMany(args as Parameters<typeof db.agentTask.findMany>[0]),
          (t) => hydrateTask(t)
        );
      },
      async () => { counts.security = await hydrateSecurityStates(); },
      async () => { counts.conversations = await hydrateConversations(); },
      async () => { counts.models = await hydrateModelConfigs(); },
      async () => { counts.notifications = await hydrateNotifications(); },
      async () => {
        const users = await getUsers();
        const team = await hydrateTeam({ users });
        counts.teamMembers = team.members;
        counts.teamAudit = team.audit;
      },
      async () => { counts.admin = (await hydrateSystemConfig()) ? 1 : 0; },
      async () => { counts.audit = await hydrateAudit(); },
      async () => { counts.apiKeys = await hydrateApiKeys(); },
      async () => { counts.usage = await hydrateUsage(); },
      async () => {
        // Sequential within one task: members mirror sync expects Workspace rows in store.
        const users = await getUsers();
        counts.workspaces = await hydrateWorkspace({ users });
        counts.workspaceMembers = await hydrateWorkspaceMembers({ users });
      },
      async () => { counts.webhooks = await hydrateWebhookSubscriptions(); },
      async () => { counts.graph = await hydrateKnowledgeGraph(); },
      async () => { counts.invites = await hydrateInviteReservations(); },
    ];
    await runPool(tasks, hydrateConcurrency(), (task) => task());

    markSeeded();
    // B3: queued/parsing docs are handed back to the processing pipeline.
    const { resumePendingDocs } = await import("@/lib/kb/store");
    const resumed = resumePendingDocs();

    // Rebuild process-memory BM25 + local vector index for ready docs in O(docs)
    // (not kbs × listDocuments) with bounded concurrency (HYDRATE_INDEX_CONCURRENCY).
    const { rebuildDocIndex } = await import("@/lib/rag/indexer");
    type RebuildFn = typeof rebuildDocIndex;
    const kbSlot = getGlobalSlot<{
      kbs: Map<string, { settings?: unknown }>;
      docs: Map<string, Parameters<RebuildFn>[0]>;
    }>("__KAI_KB_STORE__");
    const settingsByKb = new Map<string, Parameters<RebuildFn>[1] | null>();
    const indexJobs: Array<{ doc: Parameters<RebuildFn>[0]; settings: Parameters<RebuildFn>[1] }> = [];
    if (kbSlot) {
      for (const doc of kbSlot.docs.values()) {
        if (doc.status !== "ready") continue;
        let settings = settingsByKb.get(doc.kbId);
        if (settings === undefined) {
          const raw = kbSlot.kbs.get(doc.kbId)?.settings;
          settings = raw ? (raw as Parameters<RebuildFn>[1]) : null;
          settingsByKb.set(doc.kbId, settings);
        }
        if (settings) indexJobs.push({ doc, settings });
      }
    }
    let reindexedDocs = 0;
    let reindexedChunks = 0;
    await runPool(indexJobs, hydrateIndexConcurrency(), async ({ doc, settings }) => {
      const r = await rebuildDocIndex(doc, settings);
      if (r.chunks > 0) {
        reindexedDocs++;
        reindexedChunks += r.chunks;
      }
    });
    counts.reindexedDocs = reindexedDocs;
    counts.chunks = reindexedChunks;

    const finishedAt = Date.now();
    state.status = "ready";
    state.finishedAt = finishedAt;
    state.durationMs = finishedAt - startedAt;
    state.counts = counts;
    state.lastError = null;
    recordHydrate(state.durationMs, true, counts.users + counts.kbs + counts.docs + counts.tasks);
    log.info(
      { durationMs: state.durationMs, attempt: state.attempt, ...counts, resumedDocs: resumed },
      "[db] Hydration complete"
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.status = "failed";
    state.finishedAt = Date.now();
    state.durationMs = state.finishedAt - startedAt;
    state.lastError = message;
    state.nextRetryAt = Date.now() + hydrateRetryBackoffMs();
    recordHydrate(state.durationMs, false);
    log.error({ err, durationMs: state.durationMs, attempt: state.attempt }, "[db] Hydration failed; resetting partial stores, readiness stays 503");
    resetPartialStores();
    throw err instanceof Error ? err : new Error(message);
  }
}
