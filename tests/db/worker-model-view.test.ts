// Real-DB regression for worker model resolution: a fresh process with an
// empty __KAI_MODEL_STORE__ (no hydrateFromDb) resolves per-user encrypted
// ModelConfig rows from DB via resolveChatConfig instead of env fallback.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { createPgAdapter } from "@/lib/db/adapter";
import { persistModelConfig } from "@/lib/db/persist";
import { runWithUser } from "@/lib/models/context";
import { chatModel, isLLMEnabled } from "@/lib/llm/provider";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "") });
const PREFIX = `wmodel_${Date.now().toString(36)}`;

suite("worker per-user model resolution from real DB (no boot hydration)", () => {
  afterAll(async () => {
    await prisma.modelConfig.deleteMany({ where: { userId: { startsWith: PREFIX } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.modelConfig.deleteMany({ where: { userId: { startsWith: PREFIX } } });
    (globalThis as Record<string, unknown>).__KAI_MODEL_STORE__ = undefined;
  });

  it("cold store inside runWithUser resolves the DB user's decrypted model over env", async () => {
    const u1 = `${PREFIX}_u1`;
    const u2 = `${PREFIX}_u2`;
    const base = {
      name: "worker",
      provider: "deepseek",
      providerName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      embeddingModel: "",
      enabled: true,
      isDefault: true,
      lastTestedAt: null,
      lastTestOk: null,
      createdAt: Date.now(),
    };
    await persistModelConfig({ ...base, id: `${u1}_m`, userId: u1, apiKey: "sk-db-u1-key", chatModel: "deepseek-u1-chat" });
    await persistModelConfig({ ...base, id: `${u2}_m`, userId: u2, apiKey: "sk-db-u2-key", chatModel: "deepseek-u2-chat" });

    // API key is encrypted at rest.
    const raw = await prisma.modelConfig.findUniqueOrThrow({ where: { id: `${u1}_m` } });
    expect(raw.apiKey).not.toContain("sk-db-u1-key");

    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      CHAT_MODEL: process.env.CHAT_MODEL,
    };
    process.env.OPENAI_API_KEY = "sk-env-should-not-win";
    process.env.CHAT_MODEL = "env-should-not-win";
    try {
      // Still cold store (only writes went to DB directly via persistModelConfig).
      expect((globalThis as Record<string, unknown>).__KAI_MODEL_STORE__).toBeUndefined();
      await expect(runWithUser(u1, () => chatModel())).resolves.toBe("deepseek-u1-chat");
      await expect(runWithUser(u2, () => chatModel())).resolves.toBe("deepseek-u2-chat");
      await expect(runWithUser(`${PREFIX}_nobody`, () => isLLMEnabled())).resolves.toBe(true);
      await expect(runWithUser(`${PREFIX}_nobody`, () => chatModel())).resolves.toBe("env-should-not-win");
    } finally {
      if (env.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
      if (env.CHAT_MODEL === undefined) delete process.env.CHAT_MODEL;
      else process.env.CHAT_MODEL = env.CHAT_MODEL;
    }
  });
});
