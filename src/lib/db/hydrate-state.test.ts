import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyWorkspaceStore } from "./store-factories";

vi.mock("@/lib/db/prisma", () => ({
  getDb: vi.fn(),
  isDbEnabled: vi.fn(() => true),
}));

import { getDb, isDbEnabled } from "./prisma";
import {
  ensureHydrated, getHydrationSnapshot, hydrateFromDb, isHydrated, isHydrationReady,
  startBackgroundHydration,
} from "./hydrate";
import { hydrateConversations } from "./hydrate/feeds";
import { hydrateInviteReservations } from "./hydrate/admin-billing";
import { hydrateTeam, hydrateWorkspace } from "./hydrate/admin-team";
import { getGlobalSlot, setGlobalSlot } from "./global-slot";

const NOW = new Date("2026-12-01T00:00:00.000Z");
type Row = Record<string, unknown>;

function keyNum(v: unknown): string | number {
  return v instanceof Date ? v.getTime() : String(v);
}

function matches(row: Row, where: Row): boolean {
  for (const [k, cond] of Object.entries(where)) {
    if (cond === undefined || cond === null) continue;
    if (typeof cond === "object" && !Array.isArray(cond)) {
      const c = cond as Row;
      if ("gt" in c && !(keyNum(row[k]) > keyNum(c.gt))) return false;
      if ("gte" in c && !(keyNum(row[k]) >= keyNum(c.gte))) return false;
      if ("in" in c && Array.isArray(c.in) && !(c.in as unknown[]).includes(row[k])) return false;
    } else if (row[k] !== cond) {
      return false;
    }
  }
  return true;
}

function makeDelegate(rows: Row[], keyField = "id") {
  const findMany = vi.fn(async (args: Record<string, unknown> = {}) => {
    const where = (args.where ?? {}) as Row;
    const filtered = rows.filter((r) => matches(r, where));
    filtered.sort((a, b) => (keyNum(a[keyField]) < keyNum(b[keyField]) ? -1 : 1));
    const take = typeof args.take === "number" ? args.take : filtered.length;
    return filtered.slice(0, take);
  });
  const findUnique = vi.fn(async ({ where }: { where: Row }) =>
    rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null
  );
  const upsert = vi.fn(async () => ({}));
  const updateMany = vi.fn(async () => ({ count: 0 }));
  return { findMany, findUnique, upsert, updateMany };
}

function makeFakeDb() {
  const users: Row[] = [
    { id: "u1", email: "owner@x.test", name: "Owner", passwordHash: "h", role: "ADMIN", status: "ACTIVE", createdAt: NOW, updatedAt: NOW },
    { id: "u2", email: "m@x.test", name: "M", passwordHash: "h", role: "EDITOR", status: "ACTIVE", createdAt: NOW, updatedAt: NOW },
    { id: "u3", email: "z@x.test", name: "Z", passwordHash: "h", role: "VIEWER", status: "BANNED", createdAt: NOW, updatedAt: NOW },
  ];
  const convs: Row[] = Array.from({ length: 505 }, (_, i) => ({
    id: `c_${String(i).padStart(4, "0")}`,
    kbId: "kb1",
    title: `conv ${i}`,
    userId: "u1",
    createdAt: NOW,
    updatedAt: new Date(NOW.getTime() + i * 1000),
  }));
  const messages: Row[] = [
    { id: "m_a1", conversationId: "c_0504", role: "assistant", content: "ans", citations: [], createdAt: new Date(NOW.getTime() + 2000) },
    { id: "m_a0", conversationId: "c_0504", role: "user", content: "q", citations: [], createdAt: new Date(NOW.getTime() + 1000) },
  ];
  const db = {
    user: makeDelegate(users),
    knowledgeBase: makeDelegate([
      { id: "kb1", name: "KB", description: "", ownerId: "u1", workspaceId: "ws1", settings: { chunkSize: 800, chunkOverlap: 80, topK: 5 }, createdAt: NOW, updatedAt: NOW },
    ]),
    kbDocument: makeDelegate([
      { id: "d1", kbId: "kb1", name: "doc.md", type: "markdown", size: 40, status: "ready", progress: 100, chunks: 1, content: "量子计算的纠错码原理与表面码拓扑保护", uploadedAt: NOW, updatedAt: NOW },
    ]),
    agentTask: makeDelegate([
      { id: "t1", topic: "research", outputFormat: "md", status: "completed", createdAt: NOW, updatedAt: NOW, userId: "u1" },
    ]),
    userSecurity: makeDelegate([], "userId"),
    conversation: makeDelegate(convs),
    message: makeDelegate(messages),
    modelConfig: makeDelegate([]),
    notification: makeDelegate([]),
    notificationPrefs: makeDelegate([], "userId"),
    team: makeDelegate([{ id: "team_default", name: "T", logoInitial: "T", plan: "pro", kbAccess: { kb1: "edit" }, kbMemberRoles: { kb1: { "M@X.test": "viewer" } }, createdAt: NOW }]),
    teamMember: makeDelegate([
      { id: "tm1", teamId: "team_default", userId: "u1", role: "OWNER", joinedAt: NOW },
      { id: "tm2", teamId: "team_default", userId: "u3", role: "VIEWER", joinedAt: new Date(NOW.getTime() + 1000) },
    ]),
    auditLog: makeDelegate([
      { id: "a1", teamId: "team_default", actor: "O", action: "kb.create", target: "kb1", detail: "", createdAt: NOW },
    ]),
    systemConfig: makeDelegate([]),
    securityAudit: makeDelegate([]),
    apiKey: makeDelegate([]),
    usageDaily: makeDelegate([]),
    userUsageDaily: makeDelegate([]),
    workspace: makeDelegate([
      { id: "ws1", name: "WS1", plan: "pro", ownerId: "u1", members: ["m@x.test"], createdAt: NOW },
    ]),
    workspaceMember: makeDelegate([]),
    webhookSubscription: makeDelegate([]),
    knowledgeEntity: makeDelegate([]),
    knowledgeRelation: makeDelegate([]),
    teamInviteReservation: makeDelegate([
      { id: "inv1", workspaceId: "ws1", email: "a@b.test", role: "VIEWER", expiresAt: new Date(Date.now() + 3600_000) },
      { id: "inv2", workspaceId: "ws1", email: "old@b.test", role: "VIEWER", expiresAt: new Date(Date.now() - 1000) },
    ]),
  };
  return db;
}

let fakeDb: ReturnType<typeof makeFakeDb>;
let getDbMock: ReturnType<typeof vi.mocked<typeof getDb>>;
let isDbEnabledMock: ReturnType<typeof vi.mocked<typeof isDbEnabled>>;

const GLOBAL_KEYS = [
  "__KAI_HYDRATE_STATE__", "__KAI_USER_STORE__", "__KAI_SECURITY_STORE__", "__KAI_KB_STORE__",
  "__KAI_CHAT_STORE__", "__KAI_AGENT_STORE__", "__KAI_MODEL_STORE__", "__KAI_NOTIF_STORE__",
  "__KAI_TEAM_STORE__", "__KAI_WORKSPACE_STORE__", "__KAI_WORKSPACE_MEMBER_STORE__",
  "__KAI_WEBHOOK_STORE__", "__KAI_GRAPH_STORE__", "__KAI_ADMIN_STORE__", "__KAI_APIKEY_STORE__",
  "__KAI_USAGE_STORE__", "__KAI_AUDIT_STORE__", "__KAI_INVITE_SEATS__",
  "__KAI_BM25__", "__KAI_BM25_DOCS__", "__KAI_VS__", "__KAI_KB_EMBED_SPACE__",
];

beforeEach(() => {
  for (const k of GLOBAL_KEYS) {
    delete (globalThis as Record<string, unknown>)[k];
  }
  fakeDb = makeFakeDb();
  vi.mocked(getDb).mockReset();
  vi.mocked(isDbEnabled).mockReset();
  getDbMock = vi.mocked(getDb);
  isDbEnabledMock = vi.mocked(isDbEnabled);
  getDbMock.mockResolvedValue(fakeDb as never);
  isDbEnabledMock.mockReturnValue(true);
  vi.stubEnv("HYDRATE_BATCH_SIZE", "2");
  vi.stubEnv("VECTOR_STORE", "memory");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const k of GLOBAL_KEYS) {
    delete (globalThis as Record<string, unknown>)[k];
  }
});

describe("hydration state machine", () => {
  it("demo mode is always ready and never queries DB", async () => {
    isDbEnabledMock.mockReturnValue(false);
    await ensureHydrated();
    await hydrateFromDb();
    startBackgroundHydration();
    expect(isHydrationReady()).toBe(true);
    expect(getHydrationSnapshot().ready).toBe(true);
    expect(isHydrated()).toBe(false); // DB hydration itself did not run
    expect(getDbMock).not.toHaveBeenCalled();
  });

  it("hydrates strictly from DB pages, eliminates N+1, rebuilds index and reaches ready", async () => {
    // Pre-existing in-memory demo seed that does NOT exist in DB.
    setGlobalSlot("__KAI_WORKSPACE_STORE__", new Map([["ws_default", { id: "ws_default", memberIds: ["ghost"] }]]));
    setGlobalSlot("__KAI_CHAT_STORE__", { conversations: new Map() });
    setGlobalSlot("__KAI_TEAM_STORE__", {
      team: { id: "team_default", name: "demo", logoInitial: "K", plan: "free", createdAt: 0 },
      members: new Map(), audit: [], kbAccess: new Map(), kbMemberRoles: new Map(), seeded: true,
    });

    startBackgroundHydration();
    expect(getHydrationSnapshot().state).toBe("running");
    // Concurrent explicit ensureHydrated joins the same in-flight promise.
    await ensureHydrated();
    await hydrateFromDb();

    const snap = getHydrationSnapshot();
    expect(snap.state).toBe("ready");
    expect(snap.ready).toBe(true);
    expect(snap.attempt).toBe(1);
    expect(snap.lastError).toBeNull();
    expect(snap.counts.users).toBe(3);
    expect(snap.counts.docs).toBe(1);
    expect(snap.counts.chunks).toBeGreaterThan(0);
    expect(isHydrated()).toBe(true);
    expect(isHydrationReady()).toBe(true);

    // Workspaces strictly from DB: no ws_default, legacy email converted to u2, owner added.
    const wsStore = getGlobalSlot<Map<string, { memberIds: string[] }>>("__KAI_WORKSPACE_STORE__")!;
    expect(wsStore.has("ws_default")).toBe(false);
    expect(wsStore.get("ws1")?.memberIds.sort()).toEqual(["u1", "u2"]);

    // Team: legacy email-keyed kbMemberRoles converted to userId via shared users, 0 user.findUnique N+1.
    expect(fakeDb.user.findUnique).not.toHaveBeenCalled();
    const teamStore = getGlobalSlot<{
      members: Map<string, { status: string; role: string }>;
      kbMemberRoles: Map<string, Record<string, string>>;
    }>("__KAI_TEAM_STORE__")!;
    expect(teamStore.kbMemberRoles.get("kb1")).toEqual({ u2: "viewer" });
    expect(teamStore.members.get("tm2")).toMatchObject({ status: "suspended", role: "viewer" });

    // Conversations capped at 500 most recent; messages fetched in `in` batches and sorted asc.
    const chatStore = getGlobalSlot<{ conversations: Map<string, { id: string; messages: Array<{ role: string }> }> }>("__KAI_CHAT_STORE__")!;
    expect(chatStore.conversations.size).toBe(500);
    expect(chatStore.conversations.has("c_0000")).toBe(false);
    expect([...chatStore.conversations.keys()][0]).toBe("c_0504");
    expect(chatStore.conversations.get("c_0504")?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(fakeDb.message.findMany.mock.calls.length).toBeLessThan(20);
    for (const call of fakeDb.message.findMany.mock.calls) {
      expect((call[0]?.where as Row | undefined)?.conversationId).toHaveProperty("in");
    }
    expect(fakeDb.conversation.findMany.mock.calls.length).toBeGreaterThan(1); // keyset pages of 2
    expect(fakeDb.user.findMany.mock.calls.length).toBe(2); // shared users snapshot across 4 consumers
  });

  it("coalesces concurrent explicit calls into one attempt", async () => {
    const results = await Promise.all([hydrateFromDb(), hydrateFromDb(), ensureHydrated(), ensureHydrated()]);
    expect(results).toEqual([undefined, undefined, undefined, undefined]);
    expect(getHydrationSnapshot().attempt).toBe(1);
    expect(getHydrationSnapshot().state).toBe("ready");
  });

  it("rejects on failure, resets partial stores, stays 503 in backoff, then retries", async () => {
    fakeDb.kbDocument.findMany.mockRejectedValue(new Error("pg connect failed on internal-host:5432"));
    await expect(hydrateFromDb()).rejects.toThrow("pg connect failed on internal-host:5432");

    let snap = getHydrationSnapshot();
    expect(snap.state).toBe("failed");
    expect(snap.ready).toBe(false);
    expect(snap.attempt).toBe(1);
    expect(snap.lastError).toContain("pg connect failed");
    expect(snap.retryAfterMs).toBeGreaterThan(0);
    expect(isHydrationReady()).toBe(false);
    // Partial user rows loaded before failure were wiped by resetPartialStores.
    const userStore = getGlobalSlot<{ users: Map<string, unknown> }>("__KAI_USER_STORE__")!;
    expect(userStore.users.size).toBe(0);

    // Within backoff: explicit ensureHydrated rejects without a new attempt; background kick no-ops.
    await expect(ensureHydrated()).rejects.toThrow("pg connect failed");
    startBackgroundHydration();
    expect(getHydrationSnapshot().attempt).toBe(1);

    // Simulate passage of HYDRATE_RETRY_BACKOFF_MS, fix DB, background retry succeeds.
    fakeDb.kbDocument.findMany.mockImplementation(async () => []);
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 60_000);
    startBackgroundHydration();
    await ensureHydrated(); // joins the running retry attempt
    nowSpy.mockRestore();

    snap = getHydrationSnapshot();
    expect(snap.state).toBe("ready");
    expect(snap.attempt).toBe(2);
    expect(snap.lastError).toBeNull();
  });

  it("rejects ensureHydrated joiners when the in-flight attempt fails", async () => {
    fakeDb.workspace.findMany.mockRejectedValue(new Error("ws boom"));
    const p1 = ensureHydrated();
    const p2 = ensureHydrated();
    const results = await Promise.allSettled([p1, p2]);
    expect(results[0].status).toBe("rejected");
    expect(results[1].status).toBe("rejected");
    expect(getHydrationSnapshot().state).toBe("failed");
  });

  it("fails (not silently resolves) when DATABASE_URL is set but getDb() is null", async () => {
    getDbMock.mockResolvedValue(null);
    await expect(hydrateFromDb()).rejects.toThrow("Prisma client failed to initialize");
    expect(getHydrationSnapshot().state).toBe("failed");
  });

  it("tolerates legacy global slot shape from older bundles", async () => {
    setGlobalSlot("__KAI_HYDRATE_STATE__", { hydrated: true, hydrating: null });
    expect(isHydrated()).toBe(true);
    await hydrateFromDb();
    expect(getDbMock).not.toHaveBeenCalled();
  });
});

describe("domain hydrator error & strictness contracts", () => {
  it("hydrateTeam rethrows DB errors instead of returning zeros", async () => {
    setGlobalSlot("__KAI_TEAM_STORE__", {
      team: {}, members: new Map(), audit: [], kbAccess: new Map(), kbMemberRoles: new Map(), seeded: false,
    });
    fakeDb.teamMember.findMany.mockRejectedValue(new Error("team_member down"));
    await expect(hydrateTeam()).rejects.toThrow("team_member down");
  });

  it("hydrateInviteReservations rethrows DB errors and filters unexpired rows", async () => {
    await expect(hydrateInviteReservations()).resolves.toBe(1);
    fakeDb.teamInviteReservation.findMany.mockRejectedValue(new Error("invite down"));
    await expect(hydrateInviteReservations()).rejects.toThrow("invite down");
  });

  it("hydrateWorkspace standalone works without ctx and clears seed-only rows", async () => {
    setGlobalSlot("__KAI_WORKSPACE_STORE__", createEmptyWorkspaceStore());
    getGlobalSlot<Map<string, unknown>>("__KAI_WORKSPACE_STORE__")!.set("ws_seed", { id: "ws_seed" });
    expect(await hydrateWorkspace()).toBe(1);
    expect([...getGlobalSlot<Map<string, unknown>>("__KAI_WORKSPACE_STORE__")!.keys()]).toEqual(["ws1"]);
  });

  it("hydrateConversations returns 0 when chat store slot missing", async () => {
    expect(await hydrateConversations()).toBe(0);
  });
});
