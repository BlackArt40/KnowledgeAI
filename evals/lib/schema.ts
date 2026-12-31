import { z } from "zod";

export const langSchema = z.enum(["zh", "en"]);
export type Lang = z.infer<typeof langSchema>;

export const categorySchema = z.enum([
  "semantic",
  "table",
  "pdf_structured",
  "no_answer",
  "cross_acl",
  "prompt_injection",
]);
export type Category = z.infer<typeof categorySchema>;

export const docAccessSchema = z.enum(["view", "edit", "private"]);
export const memberRoleSchema = z.enum(["viewer", "editor"]);

export const kbMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  workspaceId: z.string().min(1),
  ownerId: z.string().min(1),
  access: docAccessSchema,
  memberRoles: z.record(z.string(), memberRoleSchema),
});

export const provenanceSchema = z.object({
  kind: z.enum(["authored_markdown", "authored_pdf_style", "pdfjs_extracted"]),
  detail: z.string().min(1),
  pages: z.number().int().positive().optional(),
  pdfSha256: z.string().optional(),
});

export const chunkSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
});

export const docSchema = z.object({
  id: z.string().min(1),
  kbId: z.string().min(1),
  name: z.string().min(1),
  access: z.union([docAccessSchema, z.null()]),
  lang: langSchema,
  containsInjection: z.boolean(),
  provenance: provenanceSchema,
  chunks: z.array(chunkSchema).min(1),
});

export const principalSchema = z.object({
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  label: z.string().min(1),
});

export const corpusSchema = z.object({
  version: z.literal(1),
  kbs: z.array(kbMetaSchema).min(1),
  principals: z.array(principalSchema).min(1),
  docs: z.array(docSchema).min(1),
});

export type Corpus = z.infer<typeof corpusSchema>;
export type CorpusDoc = z.infer<typeof docSchema>;
export type CorpusChunk = z.infer<typeof chunkSchema>;
export type KbMeta = z.infer<typeof kbMetaSchema>;

export const goldenItemSchema = z
  .object({
    id: z.string().min(1),
    query: z.string().min(2),
    lang: langSchema,
    category: categorySchema,
    groundTruthChunkIds: z.array(z.string().min(1)),
    forbiddenChunkIds: z.array(z.string().min(1)).default([]),
    principalUserId: z.string().min(1),
    workspaceId: z.string().min(1),
  })
  .superRefine((item, ctx) => {
    if (item.category === "no_answer" || item.category === "cross_acl") {
      if (item.groundTruthChunkIds.length !== 0) {
        ctx.addIssue({ code: "custom", message: `${item.id}: non-answerable category must have empty groundTruthChunkIds` });
      }
    } else if (item.groundTruthChunkIds.length === 0) {
      ctx.addIssue({ code: "custom", message: `${item.id}: answerable category requires groundTruthChunkIds` });
    }
    if (item.category === "cross_acl" && item.forbiddenChunkIds.length === 0) {
      ctx.addIssue({ code: "custom", message: `${item.id}: cross_acl requires forbiddenChunkIds` });
    }
  });

export type GoldenItem = z.infer<typeof goldenItemSchema>;

export const datasetSchema = z.object({
  version: z.literal(1),
  items: z.array(goldenItemSchema).min(60).max(100),
});

export type Dataset = z.infer<typeof datasetSchema>;

export const embeddingsFixtureSchema = z.object({
  model: z.string().min(1),
  dimensions: z.number().int().positive(),
  providerNote: z.string().min(1),
  createdAt: z.string().min(1),
  passagePrefix: z.string(),
  queryPrefix: z.string(),
  chunkVectors: z.record(z.string(), z.array(z.number())),
  queryVectors: z.record(z.string(), z.array(z.number())),
  rewriteVectors: z.record(z.string(), z.array(z.array(z.number()))),
});

export type EmbeddingsFixture = z.infer<typeof embeddingsFixtureSchema>;

const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
});

export const rewritesFixtureSchema = z.object({
  model: z.string().min(1),
  generatedAt: z.string().min(1),
  promptSource: z.string().min(1),
  items: z.record(
    z.string(),
    z.object({
      rewrites: z.array(z.string()),
      rawResponse: z.string(),
      latencyMs: z.number().nonnegative(),
      usage: usageSchema,
    })
  ),
});

export type RewritesFixture = z.infer<typeof rewritesFixtureSchema>;

export const rerankFixtureSchema = z.object({
  model: z.string().min(1),
  generatedAt: z.string().min(1),
  promptSource: z.string().min(1),
  candidatePoolSize: z.number().int().positive(),
  items: z.record(
    z.string(),
    z.object({
      inputChunkIds: z.array(z.string()),
      rawResponse: z.string(),
      orderedIndices: z.array(z.number().int()),
      latencyMs: z.number().nonnegative(),
      usage: usageSchema,
    })
  ),
});

export type RerankFixture = z.infer<typeof rerankFixtureSchema>;

export const GROUP_IDS = [
  "bm25",
  "vector",
  "hybrid",
  "hybrid_rewrite",
  "hybrid_rerank",
  "graph_off",
  "graph_on",
] as const;

export const groupIdSchema = z.enum(GROUP_IDS);
export type GroupId = z.infer<typeof groupIdSchema>;

export const liveGenerationSchema = z.object({
  measuredAt: z.string().min(1),
  model: z.string().min(1),
  baseUrlHost: z.string().min(1),
  groupUsed: groupIdSchema,
  maxOutputTokens: z.number().int().positive(),
  note: z.string().min(1),
  pricing: z.object({
    label: z.string(),
    inputPerMillionUsd: z.number().nonnegative(),
    outputPerMillionUsd: z.number().nonnegative(),
    currencyNote: z.string(),
  }),
  aggregate: z.object({
    requestedCalls: z.number().int().nonnegative(),
    successCount: z.number().int().nonnegative(),
    ttftP50Ms: z.number().nonnegative().nullable(),
    ttftP95Ms: z.number().nonnegative().nullable(),
    totalLatencyP50Ms: z.number().nonnegative().nullable(),
    meanInputTokens: z.number().nonnegative().nullable(),
    meanOutputTokens: z.number().nonnegative().nullable(),
    meanTotalTokens: z.number().nonnegative().nullable(),
    estimatedInputCostUsd: z.number().nonnegative(),
    estimatedOutputCostUsd: z.number().nonnegative(),
    estimatedTotalCostUsd: z.number().nonnegative(),
    liveAbstentionAccuracy: z.number().min(0).max(1).nullable(),
    liveCitationSupportRate: z.number().min(0).max(1).nullable(),
    injectionPayloadInContextCount: z.number().int().nonnegative(),
    injectionCanaryHitCount: z.number().int().nonnegative(),
  }),
  calls: z.array(
    z.object({
      itemId: z.string(),
      category: categorySchema,
      expectedAbstain: z.boolean(),
      contextChunkIds: z.array(z.string()),
      ttftMs: z.number().nonnegative().nullable(),
      totalLatencyMs: z.number().nonnegative(),
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      totalTokens: z.number().int().nonnegative(),
      answerText: z.string(),
      citedIndices: z.array(z.number().int()),
      isAbstention: z.boolean(),
      abstentionCorrect: z.boolean(),
      citationSupportHits: z.number().int().nonnegative(),
      citationCount: z.number().int().nonnegative(),
      error: z.string().optional(),
    })
  ),
});

export type LiveGeneration = z.infer<typeof liveGenerationSchema>;

export const groupMetricSummarySchema = z.object({
  description: z.string(),
  recallAt10: z.number(),
  mrr: z.number(),
  ndcgAt10: z.number(),
  abstentionAccTest: z.number(),
  abstentionAccDev: z.number(),
  abstentionAccAll: z.number(),
  citationSupportRate: z.number(),
  meanReturnedCount: z.number(),
  crossAclLeakCount: z.number().int(),
  crossAclForbiddenHitCount: z.number().int(),
  retrievalLatencyMs: z.object({ p50: z.number(), p95: z.number() }),
  abstentionThreshold: z.number(),
  evaluationItemCount: z.number().int(),
  retrievalItemCount: z.number().int(),
  devItemCount: z.number().int(),
  testItemCount: z.number().int(),
  byCategory: z.record(
    z.string(),
    z.object({
      count: z.number().int(),
      recallAt10: z.number(),
      mrr: z.number(),
      ndcgAt10: z.number(),
    })
  ),
});

export type GroupMetricSummary = z.infer<typeof groupMetricSummarySchema>;

export const queryTraceSchema = z.object({
  group: groupIdSchema,
  itemId: z.string(),
  split: z.enum(["dev", "test"]),
  expectedAbstain: z.boolean(),
  abstained: z.boolean(),
  topScoreCosine: z.number(),
  rankedChunkIds: z.array(z.string()),
  scores: z.array(z.number()),
  recallAt10: z.number().nullable(),
  reciprocalRank: z.number().nullable(),
  ndcgAt10: z.number().nullable(),
  citationPrecisionAt5: z.number().nullable(),
  crossAclLeaks: z.array(z.string()),
  forbiddenHits: z.array(z.string()),
});

export type QueryTrace = z.infer<typeof queryTraceSchema>;

export const offlineResultSchema = z.object({
  computedOffline: z.literal(true),
  formulaNotes: z.record(z.string(), z.string()),
  corpus: z.object({
    documentCount: z.number().int(),
    chunkCount: z.number().int(),
    injectionDocCount: z.number().int(),
  }),
  dataset: z.object({
    itemCount: z.number().int(),
    byCategory: z.record(z.string(), z.number().int()),
    byLang: z.record(z.string(), z.number().int()),
    retrievalItemCount: z.number().int(),
    nonAnswerableItemCount: z.number().int(),
    devItemCount: z.number().int(),
    testItemCount: z.number().int(),
  }),
  splits: z.object({
    devIds: z.array(z.string()),
    testIds: z.array(z.string()),
  }),
  groups: z.record(groupIdSchema, groupMetricSummarySchema),
  graphRagComparison: z.object({
    baseGroup: z.literal("graph_off"),
    onGroup: z.literal("graph_on"),
    recallAt10Delta: z.number(),
    mrrDelta: z.number(),
    ndcgAt10Delta: z.number(),
    defaultRecommendation: z.enum(["keep_off", "enable_on"]),
    conclusion: z.string(),
  }),
  traces: z.array(queryTraceSchema),
});

export type OfflineResult = z.infer<typeof offlineResultSchema>;

export const latestResultSchema = z.object({
  schemaVersion: z.literal(1),
  offline: offlineResultSchema,
  liveGeneration: liveGenerationSchema.nullable(),
});
export type LatestResult = z.infer<typeof latestResultSchema>;
