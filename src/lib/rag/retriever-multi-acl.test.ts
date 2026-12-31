// Multi-query rewrite / cross-query RRF fusion must propagate visibleDocIds to EVERY
// sub-query so private chunks cannot sneak into the fused candidate list or reranker.
// Only query-rewrite is stubbed (LLM not configured in unit tests); retriever/search are real.
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import type { KbDocument, KbSettings } from "@/lib/kb/types";

vi.mock("./query-rewrite", () => ({
  rewriteQuery: vi.fn(async (q: string) => [q, `${q} 指南`, `${q} 说明`]),
}));

import { retrieve } from "./retriever";
import { indexDocument } from "./indexer";
import { clearKb } from "./vector-index";

const KB = "acl-multi-query-kb";
const settings: KbSettings = { chunkSize: 200, chunkOverlap: 0, embeddingModel: "local", topK: 3 };
const PUB_IDS = ["mq-pub-0", "mq-pub-1", "mq-pub-2", "mq-pub-3"];
let rewriteCalls = 0;

beforeAll(async () => {
  await clearKb(KB);
  const { getKbStore } = await import("@/lib/kb/state");
  getKbStore().seeded = true;

  for (let i = 0; i < 6; i++) {
    const content = `SECRET_MQ_CANARY_${i} 财务预算审批流程 机密条款 ${"财务预算审批流程 ".repeat(6)}`;
    const d: KbDocument = {
      id: `mq-priv-${i}`, kbId: KB, name: `priv${i}.md`, type: "markdown", size: content.length,
      status: "ready", progress: 100, chunks: 1, content, uploadedAt: Date.now(),
    };
    await indexDocument(d, settings);
  }
  for (const id of PUB_IDS) {
    const content = `${id} 公开财务预算审批流程 指南与说明，供团队查阅。`;
    const d: KbDocument = {
      id, kbId: KB, name: `${id}.md`, type: "markdown", size: content.length,
      status: "ready", progress: 100, chunks: 1, content, uploadedAt: Date.now(),
    };
    await indexDocument(d, settings);
  }
});

afterAll(async () => {
  await clearKb(KB);
});

describe("multi-query retrieve with visibleDocIds", () => {
  it("applies visibility to every rewritten sub-query and the fused RRF pool", async () => {
    const { rewriteQuery } = await import("./query-rewrite");
    vi.mocked(rewriteQuery).mockImplementation(async (q) => {
      rewriteCalls++;
      return [q, `${q} 指南`, `${q} 说明`];
    });

    const out = await retrieve(KB, "财务预算审批流程", 3, new Set(PUB_IDS));
    expect(rewriteCalls).toBe(1);
    expect(out).toHaveLength(3);
    expect(out.every((r) => PUB_IDS.includes(r.docId))).toBe(true);
    expect(out.every((r) => !r.text.includes("SECRET_MQ_CANARY"))).toBe(true);

    expect(await retrieve(KB, "财务预算审批流程", 3, new Set())).toEqual([]);
  });
});
