/**
 * Reads the main worktree's `.env.local` programmatically for one-time fixture
 * and live-LLM recording scripts. NEVER prints or copies secret values.
 */
import { readFileSync, existsSync } from "node:fs";

export const MAIN_ENV_LOCAL = "/Users/wsy/Project/KnowledgeAI/.env.local";

export function readEnvLocal(): Record<string, string> {
  const candidates = [MAIN_ENV_LOCAL];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const out: Record<string, string> = {};
    for (const rawLine of readFileSync(file, "utf8").split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
    return out;
  }
  throw new Error(`No .env.local found at ${candidates.join(", ")}`);
}

export function getChatGateway(): { apiKey: string; baseUrl: string; model: string } {
  const env = readEnvLocal();
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY missing in .env.local");
  const baseUrl = (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  // .env.local CHAT_MODEL (sensenova-6.8-flash) returns 404 on this gateway;
  // verified working model default is sensenova-6.9-flash.
  const model = process.env.EVAL_CHAT_MODEL || "sensenova-6.9-flash";
  return { apiKey, baseUrl, model };
}
