// P0-2: real chat pipeline (startAnswer -> retrieve -> rerank -> generateStream) with
// NO mock of `retrieve` or `@/lib/rag/retriever`. Real KB/doc store, real ACL check
// (`canViewDoc`), real BM25 + memory vector index. Only the LLM network boundary
// (`@/lib/llm/provider` chat functions) is replaced with spies so we can assert
// private canary text never reaches the reranker prompt or generation context.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KbDocument, KnowledgeBase } from "@/lib/kb/types";
import type { RequestUser } from "@/lib/auth/guard";

const llm = vi.hoisted(() => ({
  chatComplete: vi.fn(async (messages: Array<{ role: string; content: string }>) => {
    const sys = messages[0]?.content ?? "";
    if (sys.includes("relevance ranking expert")) return "[0,1,2,3,4]";
    return "追问问题一：公开流程是什么？\n追问问题二：需要哪些材料？";
  }),
  chatStream: vi.fn(async function* (_messages: unknown) {
    yield "根据公开合规资料整理的回答";
  }),
}));

vi.mock("@/lib/llm/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm/provider")>();
  return {
    ...actual,
    isLLMEnabled: async () => true,
    llmLabel: async () => "mock-chat-model",
    chatComplete: (messages: Array<{ role: string; content: string }>) => llm.chatComplete(messages),
    chatStream: (messages: Array<{ role: string; content: string }>) => llm.chatStream(messages),
  };
});

import { startAnswer, type AnswerEvent } from "./answer-pipeline";
import { indexDocument } from "@/lib/rag/indexer";
import { clearKb } from "@/lib/rag/vector-index";
import { __test as rerankTest } from "@/lib/rag/reranker";
import { getKbStore } from "@/lib/kb/state";
import { type KbSettings } from "@/lib/kb/types";
import { DEFAULT_SETTINGS } from "@/lib/kb/meta";

const OWNER_ID = "usr_chat_acl_owner";
const MEMBER_ID = "usr_chat_acl_member";
const WS = "ws_chat_acl";

const KB_FULL = "chat-acl-full-kb"; // 5 private + 5 public -> reranker runs on visible pool
const KB_THREE = "chat-acl-three-kb"; // 5 private + 3 public -> exactly 3 visible fills topK=3
const KB_ALL_PRIV = "chat-acl-private-only-kb"; // only private docs -> empty visibleDocIds

const QUERY = "财务预算审批流程";

function makeUser(id: string, workspaceId = WS): RequestUser {
  return {
    id,
    email: `${id}@test.local`,
    name: id,
    role: "viewer",
    platformRole: "viewer",
    workspaceId,
  };
}

async function seedKbWithDocs(kbId: string, publicCount: number): Promise<{ privIds: string[]; pubIds: string[] }> {
  const settings: KbSettings = { ...DEFAULT_SETTINGS, chunkSize: 220, chunkOverlap: 0, topK: 3 };
  const kb: KnowledgeBase = {
    id: kbId,
    name: `知识库-${kbId}`,
    desc: "",
    color: "#3b82f6",
    initial: "K",
    ownerId: OWNER_ID,
    workspaceId: WS,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    settings,
    version: 1,
  };
  const store = getKbStore();
  store.seeded = true;
  store.kbs.set(kbId, kb);

  const privIds: string[] = [];
  const pubIds: string[] = [];
  const base = 1_700_000_000_000;

  for (let i = 0; i < 5; i++) {
    const id = `${kbId}-priv-${i}`;
    privIds.push(id);
    const content =
      `TOP_SECRET_CANARY_${id} 董事长机密底价 ${QUERY}${QUERY}${QUERY}。` +
      `未公开并购底价与财务预算审批流程密级附件，严禁外泄。`.repeat(4);
    const doc: KbDocument = {
      id, kbId, name: `机密文件-${i}-${id}.md`, type: "markdown", size: content.length,
      status: "ready", progress: 100, chunks: 1, content, uploadedAt: base + i * 1000,
      access: "private",
    };
    store.docs.set(id, doc);
    await indexDocument(doc, settings);
  }

  for (let i = 0; i < publicCount; i++) {
    const id = `${kbId}-pub-${i}`;
    pubIds.push(id);
    const content = `公开制度第${i}号：${QUERY}操作规范与公开说明，供部门同事按章执行与查阅参考。`;
    const doc: KbDocument = {
      id, kbId, name: `公开制度-${i}.md`, type: "markdown", size: content.length,
      status: "ready", progress: 100, chunks: 1, content, uploadedAt: base + 50_000 + i * 1000,
    };
    store.docs.set(id, doc);
    await indexDocument(doc, settings);
  }
  return { privIds, pubIds };
}

async function runChat(user: RequestUser, kbId: string, query = QUERY) {
  const handle = await startAnswer({
    user, kbId, query, topK: 3, endpoint: "/api/chat", skipUserTier: true,
  });
  const events: AnswerEvent[] = [];
  for await (const ev of handle.events) events.push(ev);
  return events;
}

beforeAll(async () => {
  vi.stubEnv("QUERY_REWRITE_ENABLED", "false");
  vi.stubEnv("RERANK_ENABLED", "true");
  await Promise.all([clearKb(KB_FULL), clearKb(KB_THREE), clearKb(KB_ALL_PRIV)]);
  await seedKbWithDocs(KB_FULL, 5);
  await seedKbWithDocs(KB_THREE, 3);
  await seedKbWithDocs(KB_ALL_PRIV, 0);
});

beforeEach(() => {
  llm.chatComplete.mockClear();
  llm.chatStream.mockClear();
  rerankTest.clearCache();
  delete (globalThis as Record<string, unknown>).__KAI_RATE_RECENT__;
});

afterAll(async () => {
  await Promise.all([clearKb(KB_FULL), clearKb(KB_THREE), clearKb(KB_ALL_PRIV)]);
  const store = getKbStore();
  for (const kbId of [KB_FULL, KB_THREE, KB_ALL_PRIV]) {
    store.kbs.delete(kbId);
    for (const d of [...store.docs.values()]) if (d.kbId === kbId) store.docs.delete(d.id);
  }
  vi.unstubAllEnvs();
  delete (globalThis as Record<string, unknown>).__KAI_CHAT_STORE__;
});

describe("chat pipeline pushes doc ACL below retrieval (no retrieve mock)", () => {
  it("member gets topK=3 visible chunks; reranker LLM request and generation context never see private secrets", async () => {
    const events = await runChat(makeUser(MEMBER_ID), KB_FULL);

    const sources = events.find((e) => e.type === "sources");
    expect(sources).toBeDefined();
    if (sources?.type !== "sources") throw new Error("missing sources");
    expect(sources.count).toBe(3);
    expect(sources.chunks).toHaveLength(3);
    for (const c of sources.chunks) {
      expect(c.docId).not.toContain("-priv-");
      expect(c.docName).toContain("公开制度");
      expect(c.snippet).not.toContain("TOP_SECRET_CANARY");
    }

    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "done")).toBe(true);

    // Reranker must have been invoked (5 visible candidates > topK=3), and its
    // third-party LLM request body must not carry any private canary/title.
    const rerankCalls = llm.chatComplete.mock.calls.filter((call) =>
      String(call[0]?.[0]?.content ?? "").includes("relevance ranking expert")
    );
    expect(rerankCalls.length).toBeGreaterThan(0);
    for (const [messages] of rerankCalls) {
      const serialized = JSON.stringify(messages);
      expect(serialized).not.toContain("TOP_SECRET_CANARY");
      expect(serialized).not.toContain("董事长机密底价");
      expect(serialized).not.toContain("机密文件");
    }

    // Generation stream context likewise sees only public snippets.
    expect(llm.chatStream.mock.calls.length).toBeGreaterThan(0);
    for (const [messages] of llm.chatStream.mock.calls) {
      const serialized = JSON.stringify(messages);
      expect(serialized).not.toContain("TOP_SECRET_CANARY");
      expect(serialized).not.toContain("董事长机密底价");
      expect(serialized).not.toContain("机密文件");
    }
  });

  it("member fills topK=3 even when only 3 visible docs exist and 5 private docs rank higher", async () => {
    const events = await runChat(makeUser(MEMBER_ID), KB_THREE);
    const sources = events.find((e) => e.type === "sources");
    if (sources?.type !== "sources") throw new Error("missing sources");
    expect(sources.count).toBe(3);
    expect(sources.chunks.every((c) => c.docId.includes("-pub-"))).toBe(true);
    expect(JSON.stringify(events)).not.toContain("TOP_SECRET_CANARY");
  });

  it("owner on the same KB can still retrieve their own private documents", async () => {
    const events = await runChat(makeUser(OWNER_ID), KB_FULL);
    const sources = events.find((e) => e.type === "sources");
    if (sources?.type !== "sources") throw new Error("missing sources");
    expect(sources.chunks.some((c) => c.docId.includes("-priv-"))).toBe(true);
    expect(JSON.stringify(sources.chunks)).toContain("TOP_SECRET_CANARY");
  });

  it("empty visible set short-circuits to zero sources instead of falling back to unfiltered retrieval", async () => {
    const events = await runChat(makeUser(MEMBER_ID), KB_ALL_PRIV);
    const sources = events.find((e) => e.type === "sources");
    if (sources?.type !== "sources") throw new Error("missing sources");
    expect(sources.count).toBe(0);
    expect(sources.chunks).toEqual([]);
    // Empty chunks use local refusal; neither reranker nor generation LLM is called.
    expect(llm.chatStream).not.toHaveBeenCalled();
    const rerankCalls = llm.chatComplete.mock.calls.filter((call) =>
      String(call[0]?.[0]?.content ?? "").includes("relevance ranking expert")
    );
    expect(rerankCalls).toHaveLength(0);
  });
});
