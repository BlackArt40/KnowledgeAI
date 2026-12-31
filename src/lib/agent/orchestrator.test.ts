// runTask 的编排测试：外部/内部检索聚合、引用去重、报告三种格式、LLM 有/无、
// 失败路径、禁用节点，以及 DAG 元数据。之前 orchestrator.ts（197 行）0% 覆盖。
//
// 依赖全部 mock：检索器、外部搜索、embedding、LLM、通知、KB store、版本快照。
// 进度动画默认 pace=0（无 setTimeout）；fake timers 仅用于兼容显式注入节奏的场景。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentTask } from "@kai/shared/agent/types";
import { runTask, type AgentEvent, type RunTaskOptions } from "./orchestrator";

const h = vi.hoisted(() => ({
  retrieveCalls: [] as string[],
  externalCalls: [] as string[],
  chatCalls: [] as unknown[],
  savedVersions: [] as Array<[string, string | undefined]>,
  notified: [] as unknown[][],
  externalResults: [] as unknown[],
  externalThrows: false,
  llmEnabled: false,
  llmReply: "",
  chunkSeq: 0,
}));

vi.mock("@/lib/rag/retriever", () => ({
  retrieve: async (_kbId: string, query: string, _topK: number) => {
    h.retrieveCalls.push(query);
    const i = h.chunkSeq++;
    return [
      {
        docId: `doc_${i}`,
        docName: `文档${i}`,
        chunkIndex: i,
        text: `${query} 的检索结论内容足够长可以提炼。`,
        score: 0.9,
      },
    ];
  },
}));

vi.mock("@/lib/llm/embeddings", () => ({
  embed: () => new Float32Array([1]),
  cosine: () => 0.8,
}));

vi.mock("@/lib/llm/provider", () => ({
  isLLMEnabled: async () => h.llmEnabled,
  chatComplete: async (messages: unknown) => {
    h.chatCalls.push(messages);
    return h.llmReply;
  },
}));

vi.mock("@/lib/notifications/store", () => ({
  notify: (...args: unknown[]) => {
    h.notified.push(args);
    return null;
  },
}));

vi.mock("@/lib/kb/store", () => ({
  getKb: (id: string) =>
    id === "kb_1" ? { id, name: "产品文档", settings: { topK: 3 } } : undefined,
  listDocuments: () => [],
  canViewDoc: () => true,
}));

vi.mock("@/lib/external", () => ({
  isExternalEnabled: () => true,
  searchExternal: async (query: string) => {
    h.externalCalls.push(query);
    if (h.externalThrows) throw new Error("外部检索失败");
    return h.externalResults;
  },
}));

vi.mock("./store", () => ({
  saveVersion: (taskId: string, label?: string) => {
    h.savedVersions.push([taskId, label]);
    return undefined;
  },
}));

function makeTask(patch: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task_1",
    topic: "AI 知识库",
    workspaceId: "ws_default",
    outputFormat: "report",
    agents: ["planner", "searcher", "analyzer", "writer"],
    maxSteps: 10,
    status: "queued",
    steps: [],
    citations: [],
    outline: [],
    createdAt: 0,
    updatedAt: 0,
    userId: "usr_owner",
    ...patch,
  };
}

/** 跑一次 runTask（默认无进度延时；保留 fake timers 以兼容注入节奏的用例）。 */
async function run(patch: Partial<AgentTask> = {}, opts: RunTaskOptions = {}) {
  const events: AgentEvent[] = [];
  const task = makeTask(patch);
  vi.useFakeTimers();
  try {
    const pending = runTask(task, async (e) => {
      events.push(e);
    }, opts);
    await vi.runAllTimersAsync();
    await pending;
  } finally {
    vi.useRealTimers();
  }
  return { task, events };
}

const externalFixture = [
  { id: "ext_1", sourceType: "web", title: "外部资料", url: "https://example.com/a", snippet: "外部摘要", score: 0.7 },
  { id: "ext_2", sourceType: "arxiv", title: "论文", url: "https://arxiv.org/abs/1", snippet: "论文摘要", score: 0.6 },
  { id: "ext_3", sourceType: "github", title: "仓库", url: "https://github.com/x/y", snippet: "仓库说明", score: 0.5 },
];

beforeEach(() => {
  h.retrieveCalls.length = 0;
  h.externalCalls.length = 0;
  h.chatCalls.length = 0;
  h.savedVersions.length = 0;
  h.notified.length = 0;
  h.externalResults = [];
  h.externalThrows = false;
  h.llmEnabled = false;
  h.llmReply = "";
  h.chunkSeq = 0;
});

describe("runTask - 无 KB、走外部检索", () => {
  it("产出 report 格式报告，引用带来源类型标记，并写版本快照 + 通知", async () => {
    h.externalResults = externalFixture;

    const { task, events } = await run();

    expect(task.status).toBe("done");
    expect(task.report).toContain("# AI 知识库 调研报告");
    expect(task.report).toContain("## 一、背景概述");
    expect(task.report).toContain("数据来源：公开检索");
    expect(task.outline).toEqual(["背景概述", "现状分析", "核心趋势", "关键挑战", "建议与展望"]);

    // 没有 KB 时不查内部检索，只打外部（global 一次）
    expect(h.retrieveCalls).toEqual([]);
    expect(h.externalCalls).toEqual(["AI 知识库"]);

    // sourceLabel 对三种来源类型各自的渲染
    expect(task.citations).toHaveLength(3);
    expect(task.citations.map((c) => c.source)).toEqual([
      "🌐 https://example.com/a",
      "📄 ArXiv: https://arxiv.org/abs/1",
      "🐙 GitHub: https://github.com/x/y",
    ]);
    expect(task.citations.map((c) => c.n)).toEqual([1, 2, 3]);

    // DAG 元数据
    expect(task.dagNodes?.map((n) => n.role)).toEqual(["planner", "searcher", "analyzer", "writer"]);
    expect(task.dagNodes?.every((n) => n.status === "done")).toBe(true);
    expect(task.dagEdges).toHaveLength(3);
    expect(task.dagNodes?.[0].indegree).toBe(0);
    expect(task.parallelExecuted).toBe(false);

    // 快照 + 通知
    expect(h.savedVersions).toEqual([["task_1", "v1 · 初始报告"]]);
    expect(h.notified).toHaveLength(1);
    expect(h.notified[0][0]).toBe("usr_owner");
    expect(h.notified[0][1]).toBe("agentDone");

    // 事件：每个 step 一条（含真实 writer 节点），最后 done
    expect(events.map((e) => e.type)).toEqual(["step", "step", "step", "step", "done"]);
    expect(events.filter((e) => e.type === "step").map((e) => e.step?.role)).toEqual([
      "planner",
      "searcher",
      "analyzer",
      "writer",
    ]);
    expect(task.steps.map((s) => s.role)).toEqual(["planner", "searcher", "analyzer", "writer"]);
    expect(task.branchTriggered).toBe(false);
    expect(task.durationMs).toBeDefined();
  });

  it("没有外部来源时报告写明未检索到引用，分析节点用兜底文案", async () => {
    const { task } = await run();

    expect(task.citations).toEqual([]);
    expect(task.report).toContain("本次调研未检索到可引用的来源");
    expect(task.report).toContain("当前知识库资料有限");
  });

  it("没有 userId 时不发通知", async () => {
    const { task } = await run({ userId: undefined });
    expect(task.status).toBe("done");
    expect(h.notified).toEqual([]);
  });
});

describe("runTask - 带 KB", () => {
  it("按模板小节逐节检索内部 KB，引用全部标记为 KB 来源", async () => {
    const { task } = await run({ kbId: "kb_1", kbName: "产品文档" });

    expect(h.retrieveCalls).toHaveLength(5); // default 模板 5 个小节
    expect(task.parallelExecuted).toBe(false);
    expect(task.citations).toHaveLength(5);
    expect(task.citations.every((c) => c.source === "产品文档")).toBe(true);
    expect(task.report).toContain("数据来源：产品文档");
  });

  it("表示并行的模板会并行检索并标记 parallelExecuted", async () => {
    h.externalResults = externalFixture;
    const { task } = await run({ kbId: "kb_1", template: "competitive" });

    expect(h.retrieveCalls).toHaveLength(6); // competitive 模板 6 个小节
    expect(task.parallelExecuted).toBe(true);
    // 1 次全局外部检索 + 6 次分节外部检索
    expect(h.externalCalls).toHaveLength(7);
    // conditionalExpand 模板的 searcher -> analyzer 边标记为 conditional
    expect(task.dagEdges?.some((e) => e.from === "searcher" && e.conditional)).toBe(true);
  });

  it("未知模板回退到 default", async () => {
    const { task } = await run({ kbId: "kb_1", template: "no-such-template" });
    expect(task.outline).toHaveLength(5);
  });
});

describe("runTask - 输出格式", () => {
  it("ppt 格式按幻灯片分节", async () => {
    const { task } = await run({ outputFormat: "ppt" });
    expect(task.report).toContain("## 幻灯片 1 · 封面");
    expect(task.report).toContain("## 幻灯片 2 · 背景概述");
    expect(task.report).toContain("· 总结");
  });

  it("mindmap 格式输出缩进列表", async () => {
    const { task } = await run({ outputFormat: "mindmap" });
    expect(task.report?.startsWith("# AI 知识库")).toBe(true);
    expect(task.report).toContain("- 背景概述");
    expect(task.report).toContain("- 引用来源");
  });
});

describe("runTask - LLM 写作", () => {
  it("LLM 可用时用返回内容作为报告", async () => {
    h.llmEnabled = true;
    h.llmReply = "# LLM 报告\n\n正文";

    const { task } = await run();

    expect(task.report).toBe("# LLM 报告\n\n正文");
    expect(h.chatCalls).toHaveLength(1);
  });

  it("LLM 返回空串时回退到模板拼装", async () => {
    h.llmEnabled = true;
    h.llmReply = "";

    const { task } = await run();

    expect(task.report).toContain("调研报告");
    expect(task.report).not.toBe("");
  });

  it("ppt 与 mindmap 给 LLM 的格式提示不同", async () => {
    h.llmEnabled = true;
    h.llmReply = "# LLM 输出";

    await run({ outputFormat: "ppt" });
    const pptPrompt = JSON.stringify(h.chatCalls[0]);
    expect(pptPrompt).toContain("PPT 大纲格式");
    expect(pptPrompt).toContain("PPT 大纲");

    h.chatCalls.length = 0;
    await run({ outputFormat: "mindmap" });
    const mindmapPrompt = JSON.stringify(h.chatCalls[0]);
    expect(mindmapPrompt).toContain("Markdown 思维导图格式");
    expect(mindmapPrompt).toContain("思维导图");
  });
});

describe("runTask - 条件分支模板", () => {
  it("conditionalExpand 模板在资料不足（0 引用）时走 expand_search 分支并真正跑完 analyzer/writer", async () => {
    const { task, events } = await run({ template: "competitive" });

    expect(task.status).toBe("done");
    expect(task.branchTriggered).toBe(true);
    expect(task.report).toContain("## 一、竞品概览");
    expect(task.steps.map((s) => s.role)).toEqual(["planner", "searcher", "analyzer", "writer"]);
    expect(events.filter((e) => e.type === "step")).toHaveLength(4);
    expect(task.dagEdges?.some((e) => e.from === "searcher" && e.conditional)).toBe(true);
  });

  it("引用充足（>=2）时不触发 expand_search 分支，branchTriggered 保持 false", async () => {
    h.externalResults = externalFixture;
    const { task } = await run({ template: "competitive", maxSteps: 5 });

    expect(task.citations.length).toBeGreaterThanOrEqual(2);
    expect(task.status).toBe("done");
    expect(task.branchTriggered).toBe(false);
    expect(task.report).toContain("## 六、选型建议");
    expect(task.outline).toHaveLength(6);
  });

  it("default 模板支持通过 branchCondition 覆盖为真/假分支", async () => {
    h.externalResults = externalFixture;
    const hit = await run(
      { template: "default" },
      { branchCondition: { path: "topic", op: "contains", value: "知识库" } }
    );
    expect(hit.task.branchTriggered).toBe(true);
    expect(hit.task.status).toBe("done");

    const miss = await run(
      { template: "default" },
      { branchCondition: { path: "citations.length", op: "gt", value: 100 } }
    );
    expect(miss.task.branchTriggered).toBe(false);
    expect(miss.task.status).toBe("done");
  });
});

describe("runTask - 失败与禁用节点", () => {
  it("检索抛错时任务标记失败并发出 error 事件", async () => {
    h.externalThrows = true;

    const { task, events } = await run();

    expect(task.status).toBe("failed");
    expect(task.report).toBeUndefined();
    const err = events.find((e) => e.type === "error");
    expect(err?.message).toBe("外部检索失败");
    expect(h.savedVersions).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("禁用的 agent 节点被跳过，DAG 标为 skipped，报告仍由本地兜底生成", async () => {
    const { task, events } = await run({ agents: ["planner", "searcher", "analyzer"] });

    expect(task.status).toBe("done");
    expect(task.report).toContain("调研报告");
    expect(task.dagNodes?.find((n) => n.role === "writer")?.status).toBe("skipped");
    expect(task.dagNodes?.find((n) => n.role === "planner")?.enabled).toBe(true);
    expect(events.filter((e) => e.type === "step")).toHaveLength(3);
  });

  it("task.maxSteps 传入 runGraph：预算过小（1）时按引擎语义报错失败", async () => {
    const { task, events } = await run({ maxSteps: 1 });

    expect(task.status).toBe("failed");
    expect(task.report).toBeUndefined();
    expect(events.find((e) => e.type === "error")?.message).toMatch(/exceeded maxSteps \(1\)/);
    expect(h.savedVersions).toEqual([]);
  });

  it("UI 最小 depth（maxSteps=3）仍允许 4 个核心节点跑完", async () => {
    const { task } = await run({ maxSteps: 3 });
    expect(task.status).toBe("done");
    expect(task.steps).toHaveLength(4);
  });

  it("非有限 maxSteps 回退到引擎默认 50", async () => {
    const { task } = await run({ maxSteps: Number.NaN });
    expect(task.status).toBe("done");
  });
});

describe("runTask - locale 本地化", () => {
  it("英文 locale：步骤 detail、DAG 名称、版本标签、通知与报告模板均为英文", async () => {
    h.externalResults = externalFixture;
    const { task, events } = await run({}, { locale: "en" });

    expect(task.status).toBe("done");
    expect(task.report).toContain("# AI 知识库 Research Report");
    expect(task.report).toContain("> Source: Public search");
    expect(task.report).toContain("## 1. 背景概述");
    expect(task.report).toContain("## References");
    expect(task.dagNodes?.[0].name).toBe("Planner Agent");

    const details = events.filter((e) => e.type === "step").map((e) => e.step?.detail ?? "");
    expect(details[0]).toBe("Broke down into 5 research sub-directions");
    expect(details[1]).toBe("Retrieved 3 citations (0 internal + 3 external)");
    expect(details[2]).toBe("Extracted 5 key insights");

    expect(h.savedVersions).toEqual([["task_1", "v1 · Initial report"]]);
    expect(h.notified[0][2]).toBe("Agent research report completed");
    expect(h.notified[0][3]).toContain("AI 知识库");
  });

  it("英文 locale：零引用时的兜底文案与未检索提示为英文", async () => {
    const { task } = await run({}, { locale: "en" });
    expect(task.report).toContain("No citable sources were found for this research.");
    expect(task.report).toContain("Limited knowledge-base material is available for");
  });

  it("英文 locale：PPT / Mind map 格式与 LLM prompt 使用英文模板", async () => {
    h.llmEnabled = true;
    h.llmReply = "";

    const ppt = await run({ outputFormat: "ppt" }, { locale: "en" });
    expect(ppt.task.report).toContain("## Slide 1 · Cover");
    expect(ppt.task.report).toContain("- Source: Public search");
    expect(ppt.task.report).toContain("· Summary");
    const pptPrompt = JSON.stringify(h.chatCalls[0]);
    expect(pptPrompt).toContain("PPT outline format");
    expect(pptPrompt).toContain("Write a PPT outline");

    h.chatCalls.length = 0;
    const mind = await run({ outputFormat: "mindmap" }, { locale: "en" });
    expect(mind.task.report).toContain("- References");
    expect(JSON.stringify(h.chatCalls[0])).toContain("Mind map");
  });
});
