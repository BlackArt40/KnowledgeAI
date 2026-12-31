import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isDbEnabled: vi.fn(() => false),
  getDb: vi.fn(),
  persistModelConfig: vi.fn(async () => {}),
  deleteModelConfigFromDb: vi.fn(async () => true),
}));

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: mocks.isDbEnabled,
  getDb: mocks.getDb,
}));

vi.mock("@/lib/db/persist", () => ({
  persistModelConfig: mocks.persistModelConfig,
  deleteModelConfigFromDb: mocks.deleteModelConfigFromDb,
}));

import { encryptToString } from "@/lib/crypto";
import {
  createModel,
  deleteModel,
  ensureUserModelsFresh,
  getActiveModelForUser,
  getModel,
  setTestResult,
  updateModel,
} from "./store";
import type { ModelConfig } from "./types";

function dbRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "mdl_db_1",
    userId: "u_db",
    name: "DB model",
    provider: "deepseek",
    providerName: "DeepSeek",
    apiKey: encryptToString("sk-db-secret"),
    baseUrl: "https://api.deepseek.com/v1",
    chatModel: "deepseek-db-chat",
    embeddingModel: "db-embed",
    enabled: true,
    isDefault: true,
    lastTestedAt: new Date(1_700_000_000_000),
    lastTestOk: true,
    createdAt: new Date(1_699_999_000_000),
    ...overrides,
  };
}

function makeFindManyMock(impl: (...args: unknown[]) => Promise<unknown[]>) {
  return vi.fn(impl);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-31T00:00:00Z"));
  vi.clearAllMocks();
  mocks.isDbEnabled.mockReturnValue(false);
  mocks.getDb.mockResolvedValue(null);
  mocks.deleteModelConfigFromDb.mockResolvedValue(true);
  (globalThis as Record<string, unknown>).__KAI_MODEL_STORE__ = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ensureUserModelsFresh", () => {
  it("is a no-op in demo mode and never clobbers local demo models", async () => {
    const local = createModel("u_demo", {
      name: "demo local",
      provider: "openai",
      apiKey: "sk-local",
      baseUrl: "https://api.openai.com/v1",
      chatModel: "gpt-local",
    }) as ModelConfig;
    updateModel("u_demo", local.id, { enabled: true });

    await ensureUserModelsFresh("u_demo", 0);

    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(getActiveModelForUser("u_demo")?.id).toBe(local.id);
  });

  it("loads DB rows for the user, decrypts apiKey and maps timestamps", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => [dbRow()]);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    await ensureUserModelsFresh("u_db");

    expect(findMany).toHaveBeenCalledWith({ where: { userId: "u_db" } });
    expect(getModel("u_db", "mdl_db_1")).toMatchObject({
      apiKey: "sk-db-secret",
      provider: "deepseek",
      chatModel: "deepseek-db-chat",
      lastTestedAt: 1_700_000_000_000,
      createdAt: 1_699_999_000_000,
    });
    expect(getActiveModelForUser("u_db")?.chatModel).toBe("deepseek-db-chat");
  });

  it("serves TTL cache hits without querying DB and refetches after TTL expiry", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => [dbRow()]);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    await ensureUserModelsFresh("u_db", 10_000);
    vi.advanceTimersByTime(9_999);
    await ensureUserModelsFresh("u_db", 10_000);
    expect(findMany).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    findMany.mockResolvedValueOnce([dbRow({ id: "mdl_db_2", chatModel: "deepseek-v4" })] as never);
    await ensureUserModelsFresh("u_db", 10_000);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(getActiveModelForUser("u_db")?.chatModel).toBe("deepseek-v4");
    expect(getModel("u_db", "mdl_db_1")).toBeNull();
  });

  it("coalesces concurrent refreshes into a single in-flight query", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    let release!: (rows: unknown[]) => void;
    const findMany = makeFindManyMock(
      () => new Promise<unknown[]>((resolve) => { release = resolve; })
    );
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    const p1 = ensureUserModelsFresh("u_db");
    const p2 = ensureUserModelsFresh("u_db");
    const p3 = ensureUserModelsFresh("u_db");
    await vi.advanceTimersByTimeAsync(0);
    release([dbRow()]);
    await Promise.all([p1, p2, p3]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(getActiveModelForUser("u_db")?.id).toBe("mdl_db_1");
  });

  it("keeps stale cached models when an expired refresh fails and applies failure cooldown", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => [dbRow()]);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    await ensureUserModelsFresh("u_db", 1_000);
    vi.advanceTimersByTime(1_100);

    findMany.mockRejectedValueOnce(new Error("connection refused"));
    await expect(ensureUserModelsFresh("u_db", 1_000)).resolves.toBeUndefined();
    expect(getActiveModelForUser("u_db")?.id).toBe("mdl_db_1");
    expect(findMany).toHaveBeenCalledTimes(2);

    // Inside failure cooldown: no new DB query even though TTL is expired.
    vi.advanceTimersByTime(500);
    await ensureUserModelsFresh("u_db", 1_000);
    expect(findMany).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(2_000);
    await ensureUserModelsFresh("u_db", 1_000);
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it("cold cache failure falls back to no active model without throwing", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => {
      throw new Error("db down");
    });
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    await expect(ensureUserModelsFresh("u_db")).resolves.toBeUndefined();
    expect(getActiveModelForUser("u_db")).toBeNull();
  });

  it("treats null Prisma client as a failure without clobbering warm cache", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => [dbRow()]);
    mocks.getDb.mockResolvedValueOnce({ modelConfig: { findMany } });
    await ensureUserModelsFresh("u_db", 10);
    vi.advanceTimersByTime(20);

    mocks.getDb.mockResolvedValueOnce(null);
    await ensureUserModelsFresh("u_db", 10);
    expect(getActiveModelForUser("u_db")?.id).toBe("mdl_db_1");
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite local writes made while findMany was in flight", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    let release!: (rows: unknown[]) => void;
    const findMany = vi
      .fn()
      .mockImplementationOnce(() => new Promise<unknown[]>((resolve) => { release = resolve; }))
      .mockResolvedValue([]);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    const pending = ensureUserModelsFresh("u_local", 10);
    await vi.advanceTimersByTimeAsync(0);

    const local = createModel("u_local", {
      name: "local concurrent",
      provider: "openai",
      apiKey: "sk-local",
      baseUrl: "https://api.openai.com/v1",
      chatModel: "gpt-local",
    }) as ModelConfig;
    updateModel("u_local", local.id, { enabled: true, isDefault: true });
    release([dbRow({ userId: "u_local", id: "mdl_old", chatModel: "stale-model" })]);
    await pending;

    expect(getModel("u_local", "mdl_old")).toBeNull();
    expect(getActiveModelForUser("u_local")?.id).toBe(local.id);
  });

  it("marks setTestResult and deleteModel as local writes for TTL purposes", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => [dbRow({ userId: "u_ops" })]);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    await ensureUserModelsFresh("u_ops");
    setTestResult("u_ops", "mdl_db_1", false);
    expect(getModel("u_ops", "mdl_db_1")?.lastTestOk).toBe(false);
    expect(await deleteModel("u_ops", "mdl_db_1")).toBe(true);
    expect(await deleteModel("u_ops", "missing")).toBe(false);
    expect(mocks.deleteModelConfigFromDb).toHaveBeenCalledWith("mdl_db_1");
  });

  it("does not reuse cache timestamps across a replaced global store instance", async () => {
    mocks.isDbEnabled.mockReturnValue(true);
    const findMany = makeFindManyMock(async () => [dbRow()]);
    mocks.getDb.mockResolvedValue({ modelConfig: { findMany } });

    await ensureUserModelsFresh("u_db", 10_000);
    (globalThis as Record<string, unknown>).__KAI_MODEL_STORE__ = new Map();
    await ensureUserModelsFresh("u_db", 10_000);

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(getActiveModelForUser("u_db")?.id).toBe("mdl_db_1");
  });
});
