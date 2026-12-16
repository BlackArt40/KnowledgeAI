// runTask 的编排测试：外部/内部检索聚合、引用去重、报告三种格式、LLM 有/无、
// 失败路径、禁用节点，以及 DAG 元数据。之前 orchestrator.ts（197 行）0% 覆盖。
//
// 依赖全部 mock：检索器、外部搜索、embedding、LLM、通知、KB store、版本快照。
// 进度动画是 setTimeout 链，用 fake timers + runAllTimersAsync 压缩掉 4.2 秒等待。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentTask } from "../../../packages/shared/src/agent/types";
import { runTask, type AgentEvent } from "./orchestrator";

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

/** 跑一次 runTask，把 4.2s 的进度动画用 fake timers 压掉。 */
async function run(patch: Partial<AgentTask> = {}) {
  const events: AgentEvent[] = [];
  const task = makeTask(patch);
  vi.useFakeTimers();
  try {
    const pending = runTask(task, async (e) => {
      events.push(e);
    });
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

    // 事件：每个 step 一条，最后 done
    expect(events.map((e) => e.type)).toEqual(["step", "step", "step", "done"]);
    expect(events.filter((e) => e.type === "step").map((e) => e.step?.role)).toEqual([
      "planner",
      "searcher",
      "analyzer",
    ]);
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

describe("runTask - 演示来源标记", () => {
  it("外部演示结果带 demo 标记，引用与报告都显式标注而非冒充真实来源", async () => {
    h.externalResults = [
      {
        id: "web:demo-0",
        sourceType: "web",
        title: "演示资料",
        url: "https://example.com/demo/0",
        snippet: "演示摘要",
        score: 0.7,
        demo: true,
      },
    ];

    const { task, events } = await run();
    const cite = task.citations.find((c) => c.title === "演示资料");

    expect(cite?.demo).toBe(true);
    expect(cite?.source).toContain("演示数据");
    expect(task.report).toContain("**演示资料**（演示数据，非真实来源）");
    const searcher = events.map((e) => e.step).find((s) => s?.role === "searcher");
    expect(searcher?.detail).toContain("演示数据");
  });

  it("真实外部结果不带 demo 标记，报告也不出现演示标注", async () => {
    h.externalResults = externalFixture;

    const { task } = await run();

    expect(task.citations.every((c) => !c.demo)).toBe(true);
    expect(task.report).not.toContain("演示数据");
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
  it("conditionalExpand 模板在零引用时也继续跑完（cond 两条路径都返回 null）", async () => {
    const { task } = await run({ template: "competitive" });

    expect(task.citations).toEqual([]);
    expect(task.status).toBe("done");
    expect(task.report).toContain("本次调研未检索到可引用的来源");
    // 该模板的 searcher -> analyzer 边是条件边
    expect(task.dagEdges?.some((e) => e.from === "searcher" && e.conditional)).toBe(true);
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

  it("禁用的 agent 节点被跳过，DAG 标为 skipped，报告仍生成", async () => {
    const { task, events } = await run({ agents: ["planner", "searcher", "analyzer"] });

    expect(task.status).toBe("done");
    expect(task.dagNodes?.find((n) => n.role === "writer")?.status).toBe("skipped");
    expect(task.dagNodes?.find((n) => n.role === "planner")?.enabled).toBe(true);
    expect(events.filter((e) => e.type === "step")).toHaveLength(3);
  });
});
