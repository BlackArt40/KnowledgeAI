// P1 regression: model config create/update/test-result used to be
// memory-only while hydrateModelConfigs() read DB rows, so every restart
// silently dropped the user's provider config (including the API key).

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/persist", () => ({
  persistModelConfig: vi.fn(async () => {}),
  deleteModelConfigFromDb: vi.fn(async () => true),
}));

import { deleteModelConfigFromDb, persistModelConfig } from "@/lib/db/persist";
import {
  createModel,
  deleteModel,
  getActiveModelForUser,
  getModel,
  listModelsSafe,
  setTestResult,
  updateModel,
} from "./store";
import type { ModelConfig } from "./types";

const persist = vi.mocked(persistModelConfig);
const deleteFromDb = vi.mocked(deleteModelConfigFromDb);

beforeEach(() => {
  persist.mockClear();
  deleteFromDb.mockClear();
  (globalThis as unknown as Record<string, unknown>).__KAI_MODEL_STORE__ = undefined;
});

function create(): ModelConfig {
  return createModel("usr_1", {
    name: "my model",
    provider: "openai",
    apiKey: "sk-test",
    baseUrl: "https://api.openai.com/v1",
    chatModel: "gpt-4o",
  }) as ModelConfig;
}

describe("model config persistence (P1)", () => {
  it("writes create, update and test-result to the DB", () => {
    const model = create();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0][0]).toMatchObject({
      id: model.id,
      userId: "usr_1",
      chatModel: "gpt-4o",
    });

    updateModel("usr_1", model.id, { name: "renamed" });
    expect(persist).toHaveBeenCalledTimes(2);

    setTestResult("usr_1", model.id, true);
    expect(persist).toHaveBeenCalledTimes(3);
    expect(persist.mock.calls[2][0]).toMatchObject({ lastTestOk: true });
  });

  it("validates create input and masks API keys in safe listings", () => {
    expect(
      createModel("usr_1", { name: "x", provider: "openai", apiKey: "sk-1", baseUrl: " ", chatModel: "gpt-4o" })
    ).toEqual({ error: "Base URL 不能为空" });
    expect(
      createModel("usr_1", { name: "x", provider: "openai", apiKey: "sk-1", baseUrl: "https://x", chatModel: " " })
    ).toEqual({ error: "对话模型不能为空" });
    expect(
      createModel("usr_1", { name: "x", provider: "openai", apiKey: " ", baseUrl: "https://x", chatModel: "gpt-4o" })
    ).toEqual({ error: "该提供商需要 API Key" });

    const model = create();
    expect(getModel("usr_1", model.id)?.name).toBe("my model");
    expect(getModel("usr_1", "missing")).toBeNull();

    const [safe] = listModelsSafe("usr_1");
    expect(safe.apiKeyMasked).toBe("•".repeat("sk-test".length));
    expect(safe.hasKey).toBe(true);
    expect("apiKey" in safe).toBe(false);
  });

  it("updateModel handles missing ids, field edits and default demotion", () => {
    const first = create();
    const second = createModel("usr_1", {
      name: "second",
      provider: "ollama",
      baseUrl: "http://localhost:11434/v1",
      chatModel: "llama3.1",
    }) as ModelConfig;

    expect(updateModel("usr_1", "missing", { name: "x" })).toEqual({ error: "模型配置不存在" });
    updateModel("usr_1", first.id, {
      name: "",
      apiKey: " sk-new ",
      baseUrl: "https://api.example.com/v1/",
      chatModel: " gpt-4.1 ",
      embeddingModel: "text-embedding-3-small",
      enabled: true,
      isDefault: true,
    });
    expect(getModel("usr_1", first.id)).toMatchObject({
      name: "my model",
      apiKey: "sk-new",
      baseUrl: "https://api.example.com/v1",
      chatModel: "gpt-4.1",
      embeddingModel: "text-embedding-3-small",
      enabled: true,
      isDefault: true,
    });
    expect(getModel("usr_1", second.id)?.isDefault).toBe(false);
    expect(getActiveModelForUser("usr_1")?.id).toBe(first.id);
  });

  it("deleteModel deletes DB-first and getActiveModelForUser falls back to first enabled", async () => {
    const disabled = updateModel(
      "usr_1",
      (createModel("usr_1", {
        name: "a",
        provider: "ollama",
        baseUrl: "http://localhost:11434/v1",
        chatModel: "llama3.1",
      }) as ModelConfig).id,
      {}
    ) as ModelConfig;
    expect(getActiveModelForUser("usr_1")).toBeNull();

    const enabled = create();
    updateModel("usr_1", enabled.id, { enabled: true });
    expect(getActiveModelForUser("usr_1")?.id).toBe(enabled.id);

    expect(await deleteModel("usr_1", "missing")).toBe(false);
    expect(await deleteModel("usr_1", enabled.id)).toBe(true);
    expect(deleteFromDb).toHaveBeenCalledWith(enabled.id);
    expect(getModel("usr_1", enabled.id)).toBeNull();
    expect(getModel("usr_1", disabled.id)?.id).toBe(disabled.id);
  });
});
