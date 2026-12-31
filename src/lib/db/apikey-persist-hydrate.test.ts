// Regression test: "create → restart → validate" contract for API keys.
//
// The bug: persistApiKey() stores the secret in the `keyHash` column (schema
// has no `secret` column), but hydrateApiKeys() read a non-existent `r.secret`
// (a cast tricked the type checker; runtime value was `undefined`). After a
// DB-mode restart every key's stored secret was undefined → validateApiKey()
// could never match → all keys silently dead.
//
// This test simulates a restart: persist a key, "reload" it via
// hydrateFromDb() from a fake DB row, and assert the in-memory secret is the
// `keyHash` value and that the plaintext secret still validates.
// (the column now always holds `sha256$<hex>`; the AES-ciphertext
// format this test used to exercise was retired.)

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { persistApiKey } from "./persist";
import { hydrateFromDb } from "./hydrate";
import { validateApiKey } from "@/lib/api-keys/store";

vi.mock("@/lib/db/prisma", () => ({
  getDb: vi.fn(),
  isDbEnabled: vi.fn(() => true),
}));

import { getDb } from "./prisma";
import { getGlobalSlot } from "./global-slot";

const PLAINTEXT = "kai_sk_persist_hydrate_contract_test_secret";
const KEY_HASH = "sha256$" + createHash("sha256").update(PLAINTEXT, "utf-8").digest("hex");

function makeDb() {
  const db: Record<string, { findMany: ReturnType<typeof vi.fn>; findUnique?: ReturnType<typeof vi.fn>; upsert: ReturnType<typeof vi.fn> }> = {};
  // Every model used by hydrateFromDb(); empty rows except apiKey below.
  for (const m of [
    "user", "knowledgeBase", "kbDocument", "agentTask", "conversation", "message",
    "modelConfig", "notification", "notificationPrefs", "team", "teamMember",
    "auditLog", "systemConfig", "securityAudit", "workspace", "workspaceMember",
    "webhookSubscription", "knowledgeEntity", "knowledgeRelation",
    "userSecurity", "usageDaily", "userUsageDaily", "teamInviteReservation",
  ]) {
    // findUnique: some hydrators (team / systemConfig) read single rows -
    // Makes a missing method throw, so the fake must cover them.
    db[m] = {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue(undefined),
    };
  }
  db.apiKey = { findMany: vi.fn(), upsert: vi.fn().mockResolvedValue(undefined) };
  const findMany = db.apiKey.findMany;
  const upsert = db.apiKey.upsert;
  return { db, findMany, upsert };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Fresh stores so hydration writes into a clean slate (ensureStores()
  // recreates whatever is missing - a store left over from another test
  // would make the apiKey row a no-op or double-count).
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    "__KAI_HYDRATE_STATE__", "__KAI_APIKEY_STORE__", "__KAI_USER_STORE__",
    "__KAI_KB_STORE__", "__KAI_CHAT_STORE__", "__KAI_TEAM_STORE__",
    "__KAI_WORKSPACE_STORE__", "__KAI_WORKSPACE_MEMBER_STORE__", "__KAI_NOTIF_STORE__",
    "__KAI_SECURITY_STORE__", "__KAI_MODEL_STORE__", "__KAI_AGENT_STORE__",
  ]) delete g[k];
});

describe("API key persist → hydrate round-trip", () => {
  it("persists the sha256$ hash into keyHash (never a plaintext `secret` column)", async () => {
    const { db, upsert } = makeDb();
    vi.mocked(getDb).mockResolvedValue(db as never);
    await persistApiKey({
      id: "key_roundtrip",
      userId: "usr_1",
      name: "roundtrip",
      secret: KEY_HASH,
      prefix: "kai_sk_persist…",
      scopes: ["chat:read"],
      status: "active",
      calls: 0,
      lastUsed: null,
      expiresAt: null,
      createdAt: Date.now(),
    });

    expect(upsert).toHaveBeenCalledTimes(1);
    const [options] = upsert.mock.calls[0];
    // persistApiKey: upsert({ where, update: data, create }) - data is `update`.
    expect(options.update.keyHash).toBe(KEY_HASH);
    expect(options.update).not.toHaveProperty("secret");
    expect(options.create.keyHash).toBe(KEY_HASH);
    // 落库的只能是哈希，绝不能是明文
    expect(options.update.keyHash).not.toContain(PLAINTEXT);
  });

  it("hydrates keys from the keyHash column and they still validate after restart", async () => {
    const { db, findMany } = makeDb();
    // Simulate the row persisted by persistApiKey() surviving a restart.
    findMany.mockResolvedValue([{
      id: "key_roundtrip",
      userId: "usr_1",
      name: "roundtrip",
      keyHash: KEY_HASH, // <-- the column hydrate MUST read (was r.secret)
      prefix: "kai_sk_persist…",
      scopes: ["chat:read"],
      status: "active",
      calls: 0,
      lastUsed: null,
      createdAt: new Date(),
    }]);
    vi.mocked(getDb).mockResolvedValue(db as never);

    await hydrateFromDb();

    const store = getGlobalSlot<{ keys: Array<{ id: string; secret: string }> }>("__KAI_APIKEY_STORE__")!;
    expect(store.keys).toHaveLength(1);
    // In-memory secret is the stored hash (consistent with createKey()).
    expect(store.keys[0].secret).toBe(KEY_HASH);
    // The plaintext secret still validates after the "restart".
    expect(validateApiKey(PLAINTEXT)?.id).toBe("key_roundtrip");
  });
});
