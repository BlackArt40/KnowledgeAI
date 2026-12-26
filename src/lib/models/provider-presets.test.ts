import { describe, expect, it } from "vitest";
import { PROVIDERS, getProvider } from "./store";
import { CreateModelRequest } from "@kai/shared/contracts/admin";

const DEPRECATED_MODEL_PREFIXES = ["moonshot-v1-", "Qwen/Qwen2.5", "deepseek-ai/DeepSeek-V3"];
const DEPRECATED_EXACT = new Set(["deepseek-chat", "deepseek-reasoner"]);

describe("provider presets (current domestic lineup)", () => {
  it("have unique ids accepted by CreateModelRequest and consistent base URLs", () => {
    const ids = PROVIDERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of PROVIDERS) {
      expect(CreateModelRequest.safeParse({ provider: p.id }).success).toBe(true);
      expect(getProvider(p.id)).toBe(p);
      if (p.id !== "custom") {
        expect(p.baseUrl).toMatch(/^https?:\/\//);
      }
      expect(new Set(p.chatModels).size).toBe(p.chatModels.length);
    }
  });

  it("prioritizes domestic providers with latest non-deprecated chat model ids", () => {
    const firstFour = PROVIDERS.slice(0, 4).map((p) => p.id);
    expect(firstFour).toEqual(["deepseek", "moonshot", "qwen", "zhipu"]);

    expect(getProvider("deepseek")?.chatModels).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(getProvider("moonshot")?.chatModels).toContain("kimi-k3.1-pro");
    expect(getProvider("qwen")?.chatModels).toContain("qwen4-max");
    expect(getProvider("zhipu")?.chatModels).toContain("glm-5.4");

    for (const p of PROVIDERS) {
      for (const m of p.chatModels) {
        expect(DEPRECATED_EXACT.has(m)).toBe(false);
        for (const prefix of DEPRECATED_MODEL_PREFIXES) {
          expect(m.startsWith(prefix)).toBe(false);
        }
      }
    }
  });

  it("allows saving qwen and zhipu presets through schema provider enum", () => {
    for (const id of ["qwen", "zhipu"]) {
      const p = getProvider(id as "qwen" | "zhipu")!;
      expect(
        CreateModelRequest.safeParse({
          provider: p.id,
          baseUrl: p.baseUrl,
          chatModel: p.chatModels[0],
          apiKey: "sk-test",
        }).success
      ).toBe(true);
    }
  });
});
