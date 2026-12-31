// Verifies chat resolution in a cold-memory process (standalone worker.ts that
// never ran hydrateFromDb): user model comes from DB per userId, embeddings
// stay env-only, and env fallback still works.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isDbEnabled: vi.fn(() => true),
  getDb: vi.fn(),
  createOpenAI: vi.fn(),
  generateText: vi.fn(),
}));

vi.mock("ai", () => ({
  generateText: mocks.generateText,
  streamText: vi.fn(),
  embed: vi.fn(async () => ({ embedding: [0.1, 0.2] })),
  embedMany: vi.fn(async () => ({ embeddings: [[0.1]] })),
}));

vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: (cfg: { apiKey: string; baseURL: string }) => {
    mocks.createOpenAI(cfg);
    return {
      chat: (modelId: string) => ({ provider: "mock-openai", modelId, apiKey: cfg.apiKey, baseURL: cfg.baseURL }),
      embedding: (modelId: string) => ({ modelId }),
    };
  },
}));

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: mocks.isDbEnabled,
  getDb: mocks.getDb,
}));

vi.mock("@/lib/db/persist", () => ({
  persistModelConfig: vi.fn(async () => {}),
  deleteModelConfigFromDb: vi.fn(async () => true),
}));

import { encryptToString } from "@/lib/crypto";
import { runWithUser } from "@/lib/models/context";
import * as modelStore from "@/lib/models/store";
import { chatComplete, chatModel, embeddingModel, isLLMEnabled } from "./provider";

function dbModelRow(userId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `mdl_${userId}`,
    userId,
    name: "worker model",
    provider: "openai",
    providerName: "OpenAI",
    apiKey: encryptToString(`sk-db-${userId}`),
    baseUrl: "https://api.deepseek.com/v1",
    chatModel: `db-chat-${userId}`,
    embeddingModel: "user-embed-model",
    enabled: true,
    isDefault: true,
    lastTestedAt: null,
    lastTestOk: null,
    createdAt: new Date(1_700_000_000_000),
    ...overrides,
  };
}

const msg = [{ role: "user" as const, content: "hello" }];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isDbEnabled.mockReturnValue(true);
  (globalThis as Record<string, unknown>).__KAI_MODEL_STORE__ = undefined;
  vi.stubEnv("OPENAI_API_KEY", "sk-env");
  vi.stubEnv("OPENAI_BASE_URL", "https://env.example.com/v1");
  vi.stubEnv("CHAT_MODEL", "env-chat-model");
  vi.stubEnv("EMBEDDING_MODEL", "env-embed-model");
  mocks.generateText.mockResolvedValue({ text: "ok", usage: { inputTokens: 1, outputTokens: 1 } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("chat config resolution in a non-hydrated worker process", () => {
  it("resolves each user's DB model on a cold store without reading env OPENAI_API_KEY", async () => {
    const rowsByUser: Record<string, unknown[]> = {
      u_alice: [dbModelRow("u_alice")],
      u_bob: [dbModelRow("u_bob", { chatModel: "bob-special-model", isDefault: false })],
    };
    const findMany = vi.fn(async ({ where }: { where: { userId: string } }) => rowsByUser[where.userId] ?? []);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    const modelA = await runWithUser("u_alice", () => chatModel());
    const modelB = await runWithUser("u_bob", () => chatModel());
    expect(modelA).toBe("db-chat-u_alice");
    expect(modelB).toBe("bob-special-model");

    const text = await runWithUser("u_alice", () => chatComplete(msg));
    expect(text).toBe("ok");
    expect(mocks.createOpenAI).toHaveBeenLastCalledWith({
      apiKey: "sk-db-u_alice",
      baseURL: "https://api.deepseek.com/v1",
    });
    expect(mocks.generateText.mock.calls.at(-1)?.[0]).toMatchObject({
      model: { modelId: "db-chat-u_alice" },
    });
    expect(findMany).toHaveBeenCalledTimes(2);

    // Second turn within TTL reuses cache (no extra query for u_alice).
    await runWithUser("u_alice", () => isLLMEnabled());
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("keeps embeddings env-only even when a user chat model is active", async () => {
    mocks.getDb.mockResolvedValue({
      modelConfig: { findMany: vi.fn(async () => [dbModelRow("u_alice")]) },
    });

    const embModel = await runWithUser("u_alice", () => embeddingModel());
    expect(embModel).toBe("env-embed-model");
    await expect(runWithUser("u_alice", () => chatModel())).resolves.toBe("db-chat-u_alice");
  });

  it("falls back to env config when user has no enabled DB model or row baseUrl fails SSRF precheck", async () => {
    const findMany = vi.fn(async () => [
      dbModelRow("u_nokey", { enabled: false, isDefault: false }),
      dbModelRow("u_badurl", { baseUrl: "http://169.254.169.254/v1" }),
    ]);
    // Per-user filtering done by Prisma; emulate via filter on where.userId.
    mocks.getDb.mockResolvedValue({
      modelConfig: {
        findMany: vi.fn(async ({ where }: { where: { userId: string } }) =>
          (await findMany()).filter((r) => r.userId === where.userId)
        ),
      },
    });

    await expect(runWithUser("u_nokey", () => chatModel())).resolves.toBe("env-chat-model");
    await expect(runWithUser("u_badurl", () => chatModel())).resolves.toBe("env-chat-model");
    await expect(runWithUser("u_nokey", () => chatComplete(msg))).resolves.toBe("ok");
    expect(mocks.createOpenAI).toHaveBeenLastCalledWith({
      apiKey: "sk-env",
      baseURL: "https://env.example.com/v1",
    });
  });

  it("falls back to env config when DB query fails on a cold store", async () => {
    mocks.getDb.mockResolvedValue({
      modelConfig: {
        findMany: vi.fn(async () => {
          throw new Error("db unavailable");
        }),
      },
    });

    await expect(runWithUser("u_cold_fail", () => chatModel())).resolves.toBe("env-chat-model");
  });

  it("logs and falls back to env config if user model store lookup throws unexpectedly", async () => {
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany: vi.fn(async () => []) } });
    vi.spyOn(modelStore, "getActiveModelForUser").mockImplementationOnce(() => {
      throw new Error("unexpected store failure");
    });

    await expect(runWithUser("u_throw", () => chatModel())).resolves.toBe("env-chat-model");
  });
});
