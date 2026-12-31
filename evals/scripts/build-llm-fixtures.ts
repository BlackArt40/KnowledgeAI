/**
 * One-time live LLM fixture generation (real API via .env.local gateway):
 *   npx tsx evals/scripts/build-llm-fixtures.ts rewrites
 *   npx tsx evals/scripts/build-llm-fixtures.ts rerank
 *
 * Uses the exact system/user prompt templates from src/lib/rag/query-rewrite.ts
 * (n=3) and src/lib/rag/reranker.ts (candidates sliced to 500 chars, labels [i])
 * and the real repo parsers `parseQueryLines` and `parseIndexList`.
 * Offline evaluation NEVER calls these — it replays the committed JSON fixtures.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { parseQueryLines } from "@/lib/rag/query-rewrite";
import { parseIndexList } from "@/lib/rag/reranker";
import {
  corpusSchema,
  datasetSchema,
  embeddingsFixtureSchema,
  rerankFixtureSchema,
  rewritesFixtureSchema,
  type GoldenItem,
} from "../lib/schema";
import { getMultiQueryPool, CANDIDATE_POOL_SIZE, setupRetrieval } from "../lib/retrieval";
import { visibleDocIdsFor } from "../lib/acl";
import { getChatGateway } from "./env-local";

const REWRITE_N = 3;
const REWRITE_SYSTEM_PROMPT =
  "You are a search query expansion expert. Given a user query, generate alternative phrasings " +
  "that capture the same information need using different terminology, synonyms, or language. " +
  `Return exactly ${REWRITE_N} alternative queries, one per line. Do not number them or add any other text.`;

const RERANK_SYSTEM_PROMPT =
  "You are a relevance ranking expert. Given a user query and candidate text passages (each labeled [0], [1], etc.), " +
  "return ONLY a comma-separated list of indices ordered by relevance to the query, most relevant first. " +
  "Do not include any other text. Example output: 3,0,1,2";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function callWithRetry(
  generate: () => Promise<{ text: string; usage: { inputTokens?: number; outputTokens?: number }; ms: number }>,
  label: string,
  validate?: (text: string) => boolean
): Promise<Awaited<ReturnType<typeof generate>>> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const res = await generate();
      if (!res.text.trim()) throw new Error(`Empty LLM response for ${label}`);
      if (validate && !validate(res.text)) throw new Error(`Non-query-format LLM response for ${label}`);
      return res;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRateLimit = /rpm|rate|429|too many/i.test(msg);
      console.warn(`[${label}] attempt ${attempt} failed (${isRateLimit ? "rate-limit" : "error"}): ${msg.slice(0, 160)}`);
      await sleep(isRateLimit ? 20_000 + attempt * 5_000 : 2_000 * attempt);
    }
  }
  throw lastErr;
}

/** Concurrency pool with global minimum spacing between request starts (RPM protection). */
async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, startSlot: () => Promise<void>) => Promise<R>,
  minStartGapMs = 1_250
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let nextStart = Date.now();
  async function startSlot(): Promise<void> {
    const now = Date.now();
    const scheduled = Math.max(now, nextStart);
    nextStart = scheduled + minStartGapMs;
    const waitMs = scheduled - now;
    if (waitMs > 0) await sleep(waitMs);
  }
  async function worker(): Promise<void> {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx] as T, startSlot);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

async function main(): Promise<void> {
  const stage = process.argv[2];
  if (stage !== "rewrites" && stage !== "rerank") {
    throw new Error("Usage: npx tsx evals/scripts/build-llm-fixtures.ts <rewrites|rerank>");
  }
  const root = path.resolve(import.meta.dirname, "..");
  const corpus = corpusSchema.parse(JSON.parse(readFileSync(path.join(root, "dataset/corpus.json"), "utf8")));
  const dataset = datasetSchema.parse(JSON.parse(readFileSync(path.join(root, "dataset/dataset.json"), "utf8")));
  const gw = getChatGateway();
  // SenseNova Token Plan `sensenova-6.9-flash` is a reasoning model: with thinking enabled,
  // short-format rewrite/rerank calls often consume the entire max_tokens budget on hidden
  // reasoning and return empty content. The gateway accepts `thinking: { type: "disabled" }`
  // on /chat/completions (verified: reasoning_tokens=0). Inject it via custom fetch for these
  // mechanical formatting tasks only (offline live-generation measurement keeps gateway defaults).
  const fetchNoThinking: typeof fetch = async (input, init) => {
    if (init?.body && typeof init.body === "string") {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      body.thinking = { type: "disabled" };
      return fetch(input, { ...init, body: JSON.stringify(body) });
    }
    return fetch(input, init);
  };
  const provider = createOpenAI({ apiKey: gw.apiKey, baseURL: gw.baseUrl, fetch: fetchNoThinking });
  const model = provider.chat(gw.model);

  async function timedGenerate(
    messages: Array<{ role: "system" | "user"; content: string }>,
    temperature: number,
    startSlot: () => Promise<void>
  ) {
    await startSlot();
    const start = Date.now();
    const res = await generateText({
      model,
      messages,
      temperature,
      maxOutputTokens: 1024,
      allowSystemInMessages: true,
      maxRetries: 0,
    });
    return {
      text: res.text,
      usage: {
        inputTokens: res.usage?.inputTokens ?? 0,
        outputTokens: res.usage?.outputTokens ?? 0,
      },
      ms: Date.now() - start,
    };
  }

  if (stage === "rewrites") {
    const outPath = path.join(root, "fixtures/rewrites.json");
    const promptSource =
      "Verbatim system prompt from src/lib/rag/query-rewrite.ts rewriteQueryUncached (n=3, QUERY_REWRITE_COUNT default); temperature=0.5; parsed by repo parseQueryLines(response, 3). Gateway thinking disabled via `thinking: { type: 'disabled' }` (with default thinking on, sensenova-6.9-flash often consumed >800 reasoning tokens or answered the question instead of rewriting). Deterministic post-filter keeps lines <=150 chars without markdown bold; accepted responses contain >=1 such line.";
    const items: Record<string, { rewrites: string[]; rawResponse: string; latencyMs: number; usage: { inputTokens?: number; outputTokens?: number } }> = {};
    if (existsSync(outPath)) {
      const prev = rewritesFixtureSchema.parse(JSON.parse(readFileSync(outPath, "utf8")));
      for (const [k, v] of Object.entries(prev.items)) {
        if (prev.model === gw.model && v.rewrites.length > 0) items[k] = v;
      }
      console.log(`Resuming rewrites: ${Object.keys(items).length} already complete.`);
    }
    const pending = dataset.items.filter((i) => !items[i.id]);
    let done = Object.keys(items).length;
    const total = dataset.items.length;
    const savePartial = () => {
      const partial = rewritesFixtureSchema.parse({
        model: gw.model,
        generatedAt: new Date().toISOString(),
        promptSource,
        items,
      });
      writeFileSync(outPath, `${JSON.stringify(partial, null, 2)}\n`);
    };
    await runPool(pending, 2, async (item: GoldenItem, startSlot) => {
      const r = await callWithRetry(
        () =>
          timedGenerate(
            [
              { role: "system", content: REWRITE_SYSTEM_PROMPT },
              { role: "user", content: item.query },
            ],
            0.5,
            startSlot
          ),
        `rewrite:${item.id}`,
        (text) => parseQueryLines(text, REWRITE_N).some((l) => l.length <= 150 && !l.includes("**"))
      );
      const parsed = parseQueryLines(r.text, REWRITE_N).filter((l) => l.length <= 150 && !l.includes("**"));
      items[item.id] = { rewrites: parsed, rawResponse: r.text, latencyMs: r.ms, usage: r.usage };
      done++;
      savePartial();
      if (done % 10 === 0 || done === total) console.log(`rewrites progress: ${done}/${total}`);
    });
    console.log(`Wrote fixtures/rewrites.json (${Object.keys(items).length} items, model=${gw.model})`);
    return;
  }

  // stage === "rerank": needs embeddings.json (with rewriteVectors) and rewrites.json
  const embeddings = embeddingsFixtureSchema.parse(JSON.parse(readFileSync(path.join(root, "fixtures/embeddings.json"), "utf8")));
  const rewrites = rewritesFixtureSchema.parse(JSON.parse(readFileSync(path.join(root, "fixtures/rewrites.json"), "utf8")));
  const placeholderRerank = rerankFixtureSchema.parse({
    model: gw.model,
    generatedAt: new Date().toISOString(),
    promptSource: "placeholder during fixture build (offline rerank not used while building rerank)",
    candidatePoolSize: CANDIDATE_POOL_SIZE,
    items: {},
  });
  const ctx = await setupRetrieval(corpus, embeddings, rewrites, placeholderRerank);

  const outPath = path.join(root, "fixtures/rerank.json");
  const promptSource =
    "Verbatim system & user prompt templates from src/lib/rag/reranker.ts rerank() (candidate text slice(0,500), labels [i], pool from multi-query hybrid topK=20 with ACL visibleDocIds pre-filtered); temperature=0; parsed by repo parseIndexList(response, pool.length). maxOutputTokens=1024; gateway thinking disabled via `thinking: { type: 'disabled' }` to avoid empty outputs from reasoning-budget exhaustion.";
  const items: Record<string, { inputChunkIds: string[]; rawResponse: string; orderedIndices: number[]; latencyMs: number; usage: { inputTokens?: number; outputTokens?: number } }> = {};
  if (existsSync(outPath)) {
    const prev = rerankFixtureSchema.parse(JSON.parse(readFileSync(outPath, "utf8")));
    for (const [k, v] of Object.entries(prev.items)) {
      if (prev.model === gw.model && (v.rawResponse.length > 0 || v.inputChunkIds.length <= 10)) items[k] = v;
    }
    console.log(`Resuming rerank: ${Object.keys(items).length} already complete.`);
  }
  const pending = dataset.items.filter((i) => !items[i.id]);
  let done = Object.keys(items).length;
  const total = dataset.items.length;
  const savePartial = () => {
    const partial = rerankFixtureSchema.parse({
      model: gw.model,
      generatedAt: new Date().toISOString(),
      promptSource,
      candidatePoolSize: CANDIDATE_POOL_SIZE,
      items,
    });
    writeFileSync(outPath, `${JSON.stringify(partial, null, 2)}\n`);
  };
  await runPool(pending, 2, async (item: GoldenItem, startSlot) => {
    const visible = visibleDocIdsFor(corpus, item.principalUserId, item.workspaceId);
    const pool = await getMultiQueryPool(ctx, item, CANDIDATE_POOL_SIZE, visible);
    const inputChunkIds = pool
      .map((c) => ctx.byDocKey.get(`${c.docId}::${c.chunkIndex}`))
      .filter((x): x is string => typeof x === "string");

    // Exact reranker.ts prompt construction over ACL-visible pool (slice(0, 500) per chunk)
    const labeled = pool.map((c, i) => `[${i}] ${c.text.slice(0, 500)}`).join("\n\n");
    const userPrompt = `Query: ${item.query}\n\nCandidates:\n${labeled}`;

    let rawResponse = "";
    let orderedIndices: number[] = [];
    let latencyMs = 0;
    let usage: { inputTokens?: number; outputTokens?: number } = {};
    if (pool.length > 10) {
      const r = await callWithRetry(
        () =>
          timedGenerate(
            [
              { role: "system", content: RERANK_SYSTEM_PROMPT },
              { role: "user", content: userPrompt },
            ],
            0,
            startSlot
          ),
        `rerank:${item.id}`
      );
      rawResponse = r.text;
      orderedIndices = parseIndexList(r.text, pool.length);
      latencyMs = r.ms;
      usage = r.usage;
    }
    items[item.id] = { inputChunkIds, rawResponse, orderedIndices, latencyMs, usage };
    done++;
    savePartial();
    if (done % 10 === 0 || done === total) console.log(`rerank progress: ${done}/${total}`);
  });

  const fixture = rerankFixtureSchema.parse({
    model: gw.model,
    generatedAt: new Date().toISOString(),
    promptSource,
    candidatePoolSize: CANDIDATE_POOL_SIZE,
    items,
  });
  writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`Wrote fixtures/rerank.json (${Object.keys(items).length} items, model=${gw.model})`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
