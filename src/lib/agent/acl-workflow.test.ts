// P0-2: Agent workflow document ACL pushdown with REAL retrieve / vector / BM25
// and REAL kb store (`canViewDoc` / `listDocuments`) — retriever is NOT mocked.
// External search and notifications are mocked only to avoid external network IO.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentTask } from "@kai/shared/agent/types";
import type { KbDocument, KnowledgeBase, KbSettings } from "@/lib/kb/types";

vi.mock("@/lib/external", () => ({
  isExternalEnabled: () => false,
  searchExternal: vi.fn(async () => []),
}));
vi.mock("@/lib/notifications/store", () => ({ notify: vi.fn() }));

import { runTask } from "./orchestrator";
import { buildGraph, type AgentGraphState } from "./workflow";
import { runGraph } from "./graph";
import { indexDocument } from "@/lib/rag/indexer";
import { clearKb } from "@/lib/rag/vector-index";
import { getKbStore } from "@/lib/kb/state";
import { DEFAULT_SETTINGS } from "@/lib/kb/meta";

const KB = "agent-acl-real-kb";
const OWNER_ID = "usr_agent_acl_owner";
const MEMBER_ID = "usr_agent_acl_member";
const WS = "ws_agent_acl";

const PRIV_IDS: string[] = [];
const PUB_IDS: string[] = [];

function makeTask(userId: string | undefined, template: string, workspaceId = WS): AgentTask {
  return {
    id: `task-${template}-${userId ?? "anon"}-${Math.random().toString(36).slice(2, 7)}`,
    topic: "财务预算审批流程",
    kbId: KB,
    kbName: "预算制度库",
    workspaceId,
    outputFormat: "report",
    agents: ["planner", "searcher", "analyzer", "writer"],
    maxSteps: 10,
    status: "queued",
    steps: [],
    citations: [],
    outline: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    userId,
    template,
  };
}

function makeState(overrides: Partial<AgentGraphState> & Record<string, unknown>): AgentGraphState {
  return {
    topic: "财务预算审批流程",
    kbId: KB,
    kbName: "预算制度库",
    outline: [],
    citations: [],
    findings: [],
    sectionChunks: new Map(),
    citeKey: new Map(),
    steps: [],
    parallelExecuted: false,
    branchTriggered: false,
    ...overrides,
  } as AgentGraphState;
}

beforeAll(async () => {
  await clearKb(KB);
  const settings: KbSettings = { ...DEFAULT_SETTINGS, chunkSize: 220, chunkOverlap: 0, topK: 3 };
  const kb: KnowledgeBase = {
    id: KB, name: "预算制度库", desc: "", color: "#3b82f6", initial: "预",
    ownerId: OWNER_ID, workspaceId: WS, createdAt: Date.now(), updatedAt: Date.now(),
    settings, version: 1,
  };
  const store = getKbStore();
  store.seeded = true;
  store.kbs.set(KB, kb);

  const sectionWords = "背景概述 现状分析 核心趋势 关键挑战 建议与展望";
  const base = 1_700_000_000_000;

  for (let i = 0; i < 5; i++) {
    const id = `agent-priv-${i}`;
    PRIV_IDS.push(id);
    const content =
      `AGENT_SECRET_CANARY_${i} 董事长私密底价 ${sectionWords} 财务预算审批流程机密附则。` +
      `${sectionWords} ${sectionWords} 内部绝密预算审批细则不得外泄。`.repeat(3);
    const doc: KbDocument = {
      id, kbId: KB, name: `绝密底稿-${i}-${id}.md`, type: "markdown", size: content.length,
      status: "ready", progress: 100, chunks: 1, content, uploadedAt: base + i * 1000,
      access: "private",
    };
    store.docs.set(id, doc);
    await indexDocument(doc, settings);
  }

  for (let i = 0; i < 4; i++) {
    const id = `agent-pub-${i}`;
    PUB_IDS.push(id);
    const content =
      `公开制度指引第${i}号：财务预算审批流程 ${sectionWords}。` +
      `面向全体成员公开的背景概述、现状分析、核心趋势、关键挑战与建议与展望。`;
    const doc: KbDocument = {
      id, kbId: KB, name: `公开制度-${i}.md`, type: "markdown", size: content.length,
      status: "ready", progress: 100, chunks: 1, content, uploadedAt: base + 50_000 + i * 1000,
    };
    store.docs.set(id, doc);
    await indexDocument(doc, settings);
  }
});

afterAll(async () => {
  await clearKb(KB);
  const store = getKbStore();
  store.kbs.delete(KB);
  for (const d of [...store.docs.values()]) if (d.kbId === KB) store.docs.delete(d.id);
});

function expectNoPrivateLeak(payload: unknown) {
  const s = JSON.stringify(payload);
  expect(s).not.toContain("AGENT_SECRET_CANARY");
  expect(s).not.toContain("董事长私密底价");
  expect(s).not.toContain("绝密底稿");
  for (const id of PRIV_IDS) expect(s).not.toContain(id);
}

describe("agent workflow document ACL (real retrieve, no retriever mock)", () => {
  it("non-owner serial gather (default template) gets only public citations and report text", async () => {
    const task = makeTask(MEMBER_ID, "default");
    await runTask(task, async () => {});
    expect(task.status).toBe("done");
    expect(task.parallelExecuted).toBe(false);
    expect(task.citations.length).toBeGreaterThan(0);
    for (const c of task.citations) {
      expect(c.title).toContain("公开制度");
    }
    expectNoPrivateLeak(task.citations);
    expectNoPrivateLeak(task.report ?? "");
  });

  it("non-owner parallel gather (competitive template) gets only public citations and report text", async () => {
    const task = makeTask(MEMBER_ID, "competitive");
    await runTask(task, async () => {});
    expect(task.status).toBe("done");
    expect(task.parallelExecuted).toBe(true);
    expect(task.citations.length).toBeGreaterThan(0);
    expect(task.citations.every((c) => c.title.includes("公开制度"))).toBe(true);
    expectNoPrivateLeak(task.citations);
    expectNoPrivateLeak(task.report ?? "");
  });

  it("owner running the same template still sees their own private documents", async () => {
    const task = makeTask(OWNER_ID, "default");
    await runTask(task, async () => {});
    expect(task.status).toBe("done");
    expect(task.citations.some((c) => c.title.includes("绝密底稿"))).toBe(true);
  });

  it("missing userId defaults safely to non-owner (private denied, public still retrieved)", async () => {
    const task = makeTask(undefined, "default");
    await runTask(task, async () => {});
    expect(task.status).toBe("done");
    expect(task.citations.length).toBeGreaterThan(0);
    expect(task.citations.every((c) => c.title.includes("公开制度"))).toBe(true);
    expectNoPrivateLeak(task.citations);
  });

  it("caller from another workspace gets an empty visible set and zero internal citations", async () => {
    const task = makeTask(MEMBER_ID, "default", "ws_other_tenant");
    await runTask(task, async () => {});
    expect(task.status).toBe("done");
    expect(task.citations).toEqual([]);
    expectNoPrivateLeak(task.report ?? "");
  });

  it("graph run with unknown kbId (kb missing) and omitted workspaceId does not throw or leak", async () => {
    const { graph } = buildGraph("default", (k) => k, 0);
    // workspaceId omitted -> falls back to kb.workspaceId; userId = OWNER_ID still sees own private docs.
    const ownerState = await runGraph(graph, makeState({ userId: OWNER_ID, workspaceId: undefined }));
    expect(ownerState.citations.some((c) => c.title.includes("公开制度") || c.title.includes("绝密底稿"))).toBe(true);

    // Unknown KB id -> kb undefined -> visibleDocIds undefined branch; retrieve returns [] safely.
    const missingKbState = await runGraph(graph, makeState({ kbId: "agent-acl-nonexistent-kb", userId: MEMBER_ID }));
    expect(missingKbState.citations).toEqual([]);
  });
});
