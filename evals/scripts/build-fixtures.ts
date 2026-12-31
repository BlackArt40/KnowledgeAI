/**
 * Builds evals/fixtures/embeddings.json from REAL pre-trained semantic model
 * `intfloat/multilingual-e5-base` (768-dim ONNX int8, mean-pooled + L2-normalized)
 * served over OpenAI-compatible HTTP by evals/scripts/local_embedding_server.py.
 *
 * Never uses local hash vectors and never fabricates vectors.
 * Run: npx tsx evals/scripts/build-fixtures.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { embedMany } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import {
  corpusSchema,
  datasetSchema,
  embeddingsFixtureSchema,
  rewritesFixtureSchema,
  type EmbeddingsFixture,
} from "../lib/schema";
import { recallAtK, mean } from "../lib/metrics";

const E5_MODEL = "intfloat/multilingual-e5-base";
const PASSAGE_PREFIX = "passage: ";
const QUERY_PREFIX = "query: ";

function round6(arr: readonly number[]): number[] {
  return arr.map((v) => Number(v.toFixed(6)));
}

async function embedBatch(embedModel: ReturnType<ReturnType<typeof createOpenAI>["embedding"]>, values: string[]): Promise<number[][]> {
  const out: number[][] = [];
  const batchSize = 32;
  for (let i = 0; i < values.length; i += batchSize) {
    const slice = values.slice(i, i + batchSize);
    const { embeddings } = await embedMany({ model: embedModel, values: slice });
    out.push(...embeddings);
  }
  return out;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] as number) * (b[i] as number);
    na += (a[i] as number) ** 2;
    nb += (b[i] as number) ** 2;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "..");
  const corpus = corpusSchema.parse(JSON.parse(readFileSync(path.join(root, "dataset/corpus.json"), "utf8")));
  const dataset = datasetSchema.parse(JSON.parse(readFileSync(path.join(root, "dataset/dataset.json"), "utf8")));

  const rewritesPath = path.join(root, "fixtures/rewrites.json");
  let rewrites: ReturnType<typeof rewritesFixtureSchema.parse> | null = null;
  try {
    rewrites = rewritesFixtureSchema.parse(JSON.parse(readFileSync(rewritesPath, "utf8")));
  } catch {
    console.log("No rewrites.json yet; embedding queries + chunks only.");
  }

  const provider = createOpenAI({
    apiKey: "local-e5-fixture-builder-no-auth",
    baseURL: process.env.EVAL_EMBEDDING_BASE_URL || "http://127.0.0.1:8765/v1",
  });
  const embedModel = provider.embedding("multilingual-e5-base");

  const allChunks = corpus.docs.flatMap((d) => d.chunks.map((c) => ({ id: c.id, text: c.text })));
  const passageInputs = allChunks.map((c) => `${PASSAGE_PREFIX}${c.text}`);
  const queryIds = dataset.items.map((i) => i.id);
  const queryInputs = dataset.items.map((i) => `${QUERY_PREFIX}${i.query}`);

  console.log(`Embedding ${passageInputs.length} passages and ${queryInputs.length} queries with ${E5_MODEL}...`);
  const rawPassages = await embedBatch(embedModel, passageInputs);
  const rawQueries = await embedBatch(embedModel, queryInputs);

  const rewriteIds: string[] = [];
  const rewriteInputs: string[] = [];
  const rewriteCounts = new Map<string, number>();
  if (rewrites) {
    for (const item of dataset.items) {
      const list = rewrites.items[item.id]?.rewrites ?? [];
      rewriteCounts.set(item.id, list.length);
      list.forEach((text, idx) => {
        rewriteIds.push(`${item.id}::rw${idx}`);
        rewriteInputs.push(`${QUERY_PREFIX}${text}`);
      });
    }
  }
  const rawRewrites = rewriteInputs.length > 0 ? await embedBatch(embedModel, rewriteInputs) : [];
  if (rawPassages.length !== passageInputs.length || rawQueries.length !== queryInputs.length) {
    throw new Error("Embedding count mismatch");
  }

  const dimensions = rawPassages[0]?.length ?? 0;
  if (dimensions === 0) throw new Error("Empty embeddings returned");

  const chunkVectors: Record<string, number[]> = {};
  allChunks.forEach((c, i) => {
    chunkVectors[c.id] = round6(rawPassages[i] as number[]);
  });
  const queryVectors: Record<string, number[]> = {};
  queryIds.forEach((id, i) => {
    queryVectors[id] = round6(rawQueries[i] as number[]);
  });
  const rewriteVectors: Record<string, number[][]> = {};
  for (const item of dataset.items) {
    const count = rewriteCounts.get(item.id) ?? 0;
    if (!rewrites || count === 0) continue;
    const vecs: number[][] = [];
    for (let k = 0; k < count; k++) {
      const pos = rewriteIds.indexOf(`${item.id}::rw${k}`);
      vecs.push(round6(rawRewrites[pos] as number[]));
    }
    rewriteVectors[item.id] = vecs;
  }

  // Rounding impact check: compare full-precision vs 6-decimal vector Recall@10 (pure cosine, no BM25)
  const recallFull: number[] = [];
  const recallRounded: number[] = [];
  for (let qi = 0; qi < dataset.items.length; qi++) {
    const item = dataset.items[qi];
    if (item.groundTruthChunkIds.length === 0) continue;
    const rankFull = [...allChunks]
      .map((c, ci) => ({ id: c.id, s: cosine(rawQueries[qi] as number[], rawPassages[ci] as number[]) }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.id);
    const rankRound = [...allChunks]
      .map((c) => ({ id: c.id, s: cosine(queryVectors[item.id] as number[], chunkVectors[c.id] as number[]) }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.id);
    recallFull.push(recallAtK(rankFull, item.groundTruthChunkIds, 10));
    recallRounded.push(recallAtK(rankRound, item.groundTruthChunkIds, 10));
  }
  const meanFull = mean(recallFull);
  const meanRounded = mean(recallRounded);
  if (meanFull - meanRounded > 0.005) {
    throw new Error(`Rounding degraded Recall@10 materially: ${meanFull} -> ${meanRounded}`);
  }

  const fixture: EmbeddingsFixture = embeddingsFixtureSchema.parse({
    model: E5_MODEL,
    dimensions,
    providerNote:
      "Real pre-trained intfloat/multilingual-e5-base (XLM-RoBERTa) ONNX int8 weights from onnx-community/multilingual-e5-base-ONNX, mean-pooled with attention mask and L2-normalized, served locally via OpenAI-compatible /v1/embeddings (evals/scripts/local_embedding_server.py). NOT hash vectors. E5 passage/query prefixes applied before embedding.",
    createdAt: new Date().toISOString(),
    passagePrefix: PASSAGE_PREFIX,
    queryPrefix: QUERY_PREFIX,
    chunkVectors,
    queryVectors,
    rewriteVectors,
  });

  const outPath = path.join(root, "fixtures/embeddings.json");
  writeFileSync(outPath, `${JSON.stringify(fixture)}\n`);
  const sizeBytes = readFileSync(outPath).byteLength;
  console.log(
    `Wrote ${outPath} (${(sizeBytes / 1024 / 1024).toFixed(2)} MiB, dims=${dimensions}). Pure vector Recall@10 (unfiltered, diagnostic) full=${meanFull.toFixed(6)} rounded6=${meanRounded.toFixed(6)}`,
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
