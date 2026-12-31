// Route A DAG hardening tests: real writer inside the graph, zod structured
// output validation + repair/fallback, timeout/bounded retry/AbortSignal to LLM,
// run cancellation registry cleanup, and explicit cancel route contract.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask } from "@kai/shared/agent/types";
import type { ChatMessage, ChatOptions } from "@/lib/llm/types";

const h = vi.hoisted(() => ({
  chatCalls: 0,
  chatOpts: [] as (ChatOptions | undefined)[],
  chatImpl: null as null | ((messages: ChatMessage[], opts?: ChatOptions) => Promise<string>),
  llmEnabled: false,
  llmReply: "",
  externalMode: "ok" as "ok" | "throw" | "string-throw",
  retrieveSeq: 0,
}));

vi.mock("@/lib/llm/provider", () => ({
  isLLMEnabled: async () => h.llmEnabled,
  chatComplete: async (messages: ChatMessage[], opts?: ChatOptions) => {
    h.chatCalls++;
    h.chatOpts.push(opts);
    if (h.chatImpl) return h.chatImpl(messages, opts);
    return h.llmReply;
  },
}));

vi.mock("@/lib/llm/embeddings", () => ({
  embed: () => new Float32Array([1, 0]),
  cosine: () => 0.75,
}));

vi.mock("@/lib/rag/retriever", () => ({
  retrieve: async (kbId: string, query: string) => {
    h.retrieveSeq++;
    return [{
      docId: `doc_${h.retrieveSeq}`,
      docName: `内部文档${h.retrieveSeq}`,
      chunkIndex: 0,
      text: `${kbId} ${query} 的内部结论段落内容足够长用于句子抽取。`,
      score: 0.9,
    }];
  },
}));

vi.mock("@/lib/external", () => ({
  isExternalEnabled: () => true,
  searchExternal: async () => {
    if (h.externalMode === "throw") throw new Error("外部源暂时不可用");
    if (h.externalMode === "string-throw") throw "string search failure";
    return [{
      id: `ext_${h.retrieveSeq++}`,
      sourceType: "web",
      title: "外部来源",
      url: "https://example.com/ext",
      snippet: "外部资料摘要内容",
      score: 0.6,
    }];
  },
}));

vi.mock("@/lib/notifications/store", () => ({ notify: vi.fn() }));
vi.mock("@/lib/db/persist", () => ({
  persistTask: async () => {},
  deleteAgentTaskFromDb: async () => true,
}));

import { runTask, type AgentEvent, type RunTaskOptions } from "./orchestrator";
import { buildGraph, type AgentGraphState } from "./workflow";
import { runGraph } from "./graph";
import { writeReport, composeReport } from "./report";
import { StructuredReportSchema, WriterOutputSchema, SearcherOutputSchema, SearchExpansionSchema } from "./schemas";
import { cancelTaskRun, registerTaskRun } from "./cancellation";
import { getTask, saveTask, createTask } from "./store";
import { notify } from "@/lib/notifications/store";
import { getI18nInstance } from "@kai/shared/i18n/translate";

const i18nT = getI18nInstance().getFixedT("zh-CN");
const t = (key: string, vars?: Record<string, string | number>) => String(i18nT(key, vars));

function makeTask(patch: Partial<AgentTask> = {}): AgentTask {
  return {
    id: `task_ra_${Math.random().toString(36).slice(2, 9)}`,
    topic: "AI 知识库路线A",
    workspaceId: "ws_ra",
    outputFormat: "report",
    agents: ["planner", "searcher", "analyzer", "writer"],
    maxSteps: 5,
    status: "queued",
    steps: [],
    citations: [],
    outline: [],
    createdAt: 0,
    updatedAt: 0,
    userId: "usr_ra",
    ...patch,
  };
}

async function run(
  patch: Partial<AgentTask> = {},
  opts: RunTaskOptions = {}
): Promise<{ task: AgentTask; events: AgentEvent[] }> {
  const task = makeTask(patch);
  const events: AgentEvent[] = [];
  await runTask(task, async (e) => { events.push(e); }, opts);
  return { task, events };
}

beforeEach(() => {
  h.chatCalls = 0;
  h.chatOpts = [];
  h.chatImpl = null;
  h.llmEnabled = false;
  h.llmReply = "";
  h.externalMode = "ok";
  h.retrieveSeq = 0;
  vi.mocked(notify).mockClear();
});

describe("writer DAG 节点与 zod 结构化输出", () => {
  it("writer 节点在图内产出报告与结构化 reportDocument（不再是空 {}）", async () => {
    h.llmEnabled = true;
    h.llmReply = JSON.stringify({
      markdown: "# 图内 LLM 报告\n\n正文[1]",
      sections: [{ title: "背景", content: "正文[1]", citations: [1] }],
    });

    const { task, events } = await run();

    expect(task.status).toBe("done");
    expect(task.report).toBe("# 图内 LLM 报告\n\n正文[1]");
    expect(task.steps.map((s) => s.role)).toEqual(["planner", "searcher", "analyzer", "writer"]);
    expect(task.steps[3].detail).toContain("1");
    expect(events.at(-1)).toMatchObject({ type: "done", task: { report: task.report } });
    expect(h.chatCalls).toBe(1);
    expect(h.chatOpts[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("writer 支持 ```json 代码围栏输出并经过 WriterOutputSchema 校验", async () => {
    h.llmEnabled = true;
    h.llmReply = "以下是报告：\n```json\n" + JSON.stringify({
      markdown: "# 围栏报告",
      sections: [{ title: "A", content: "B", citations: [] }],
    }) + "\n```";

    const { task } = await run();
    expect(task.report).toBe("# 围栏报告");
    expect(task.status).toBe("done");
  });

  it.each([
    "{not valid json",
    '{"markdown": 123, "sections": []}',
    '{"markdown":"ok","sections":[]}',
    "```json\n{broken}\n```",
    "",
  ])("畸形/空 LLM 输出（%s）回退到本地结构化拼装而非返回原始坏 JSON 或 {}", async (reply) => {
    h.llmEnabled = true;
    h.llmReply = reply;
    const { task } = await run();

    expect(task.status).toBe("done");
    expect(task.report).toContain("AI 知识库路线A 调研报告");
    expect(task.report).not.toBe("{not valid json");
    expect(task.report).not.toBe("{}");
  });

  it("直接跑图验证 finalState.reportDocument 通过 zod（含禁用 analyzer 时的空 sections 兜底）", async () => {
    h.llmEnabled = true;
    h.llmReply = "纯 Markdown 正文";
    const { graph } = buildGraph("default", t, 0, { locale: "zh-CN" });
    const initial: AgentGraphState = {
      topic: "纯文本兜底",
      outputFormat: "mindmap",
      outline: [],
      citations: [],
      findings: [],
      sectionChunks: new Map(),
      citeKey: new Map(),
      steps: [],
      parallelExecuted: false,
      branchTriggered: false,
    };
    const final = await runGraph(graph, initial, { enabledNodes: new Set(["writer"]) });
    expect(WriterOutputSchema.safeParse({
      report: final.report,
      reportDocument: final.reportDocument,
      steps: final.steps,
    }).success).toBe(true);
    expect(final.reportDocument?.sections).toEqual([
      { title: "纯文本兜底", content: "纯 Markdown 正文", citations: [] },
    ]);
  });

  it("LLM 关闭且 analyzer/writer 启用时 writer 在图内走本地结构化拼装；禁用 analyzer 也有非空 sections", async () => {
    h.llmEnabled = false;
    const { graph } = buildGraph("default", t);
    const final = await runGraph(graph, {
      topic: "无分析节点",
      outline: [],
      citations: [],
      findings: [],
      sectionChunks: new Map(),
      citeKey: new Map(),
      steps: [],
      parallelExecuted: false,
      branchTriggered: false,
    }, { enabledNodes: new Set(["writer"]) });

    expect(StructuredReportSchema.safeParse(final.reportDocument).success).toBe(true);
    expect(final.reportDocument?.sections.length).toBe(1);
    expect(final.report).toContain("无分析节点");
  });

  it("writeReport 对 schema 合法 JSON 与非空纯文本分别走结构化与兼容分支", async () => {
    h.llmEnabled = true;
    h.llmReply = '{"markdown":"# JSON 标题","sections":[{"title":"S","content":"C","citations":[2]}]}';
    const baseCtx = { outline: ["S"], citations: [], findings: [] };
    const jsonRes = await writeReport({ topic: "T", outputFormat: "report" }, baseCtx, "en", t);
    expect(jsonRes.reportDocument.sections).toEqual([{ title: "S", content: "C", citations: [2] }]);

    h.llmReply = "Plain markdown body";
    const mdRes = await writeReport({ topic: "T", outputFormat: "report" }, baseCtx, "en", t);
    expect(mdRes.report).toBe("Plain markdown body");
    expect(mdRes.reportDocument.sections).toHaveLength(1);

    // 直接验证 composeReport 与 schema 对非 Map / 空 report 的拒绝分支
    expect(SearcherOutputSchema.safeParse({
      sectionChunks: {}, citeKey: new Map(), citations: [], parallelExecuted: false, steps: [],
    }).success).toBe(false);
    expect(SearcherOutputSchema.safeParse({
      sectionChunks: new Map(), citeKey: {}, citations: [], parallelExecuted: false, steps: [],
    }).success).toBe(false);
    expect(SearchExpansionSchema.safeParse({
      sectionChunks: {}, citations: [], branchTriggered: false,
    }).success).toBe(false);
    expect(WriterOutputSchema.safeParse({ report: "", reportDocument: jsonRes.reportDocument, steps: [] }).success).toBe(false);
    expect(composeReport({ topic: "T", outputFormat: "report" }, baseCtx, "en", t)).toContain("引用来源");
  });
});

describe("条件分支只执行选中臂（含内部 expand_search 节点）", () => {
  it("自定义 branchCondition 为 true 时只跑 expand_search 臂，branchTriggered=true", async () => {
    const visited: string[] = [];
    const { graph } = buildGraph("default", t, 0, {
      branchCondition: { path: "topic", op: "contains", value: "自定义真分支" },
    });
    const final = await runGraph(graph, {
      topic: "自定义真分支",
      outline: [],
      citations: [],
      findings: [],
      sectionChunks: new Map(),
      citeKey: new Map(),
      steps: [],
      parallelExecuted: false,
      branchTriggered: false,
    }, {
      enabledNodes: new Set(["planner", "searcher", "analyzer", "writer"]),
      emit: async (e) => { if (e.type === "node_start" && e.nodeId) visited.push(e.nodeId); },
    });

    expect(visited).toEqual(["planner", "searcher", "expand_search", "analyzer", "writer"]);
    expect(final.branchTriggered).toBe(true);
    expect(final.citations.length).toBeGreaterThan(0);
  });

  it("自定义 branchCondition 为 false 时跳过 expand_search 直接进 analyzer，branchTriggered=false", async () => {
    const visited: string[] = [];
    const { graph } = buildGraph("default", t, 0, {
      branchCondition: { path: "topic", op: "contains", value: "不存在的词" },
    });
    const final = await runGraph(graph, {
      topic: "自定义假分支",
      outputFormat: "report",
      outline: [],
      citations: [],
      findings: [],
      sectionChunks: new Map(),
      citeKey: new Map(),
      steps: [],
      parallelExecuted: false,
      branchTriggered: false,
    }, {
      enabledNodes: new Set(["planner", "searcher", "analyzer", "writer"]),
      emit: async (e) => { if (e.type === "node_start" && e.nodeId) visited.push(e.nodeId); },
    });

    expect(visited).toEqual(["planner", "searcher", "analyzer", "writer"]);
    expect(final.branchTriggered).toBe(false);
  });

  it("带 KB 的串行 expand 分支会合并新增内部 chunk 到 sectionChunks", async () => {
    const { graph } = buildGraph("default", t, 0, {
      branchCondition: { path: "topic", op: "contains", value: "KB 扩展" },
    });
    const initial: AgentGraphState = {
      topic: "KB 扩展检索",
      kbId: "kb_missing_in_store", // getKb undefined -> hasExternal true via external enabled
      outline: [],
      citations: [],
      findings: [],
      sectionChunks: new Map(),
      citeKey: new Map(),
      steps: [],
      parallelExecuted: false,
      branchTriggered: false,
    };
    const final = await runGraph(graph, initial);
    expect(final.branchTriggered).toBe(true);
    expect(final.sectionChunks.size).toBeGreaterThan(0);
    expect(final.citations.length).toBeGreaterThan(1); // 基础检索 + 扩展检索去重后新增引用
  });

  it("节点 fn 收到非 Error abort reason 时抛回退错误", async () => {
    const { graph } = buildGraph("default", t);
    const fakeSignal = { aborted: true, reason: "plain string" } as AbortSignal;
    for (const id of ["planner", "searcher", "analyzer", "writer", "expand_search"]) {
      const node = graph.nodes.get(id);
      if (!node) continue;
      await expect(node.fn({
        topic: "x", outline: [], citations: [], findings: [],
        sectionChunks: new Map(), citeKey: new Map(), steps: [], parallelExecuted: false, branchTriggered: false,
      }, undefined, { signal: fakeSignal })).rejects.toThrow("Agent run cancelled");
    }
  });
});

describe("节点超时/有限重试/AbortSignal 传到 LLM 与取消注册表清理", () => {
  it("writer LLM 瞬时失败默认重试 1 次后成功，失败尝试不重复写入 steps", async () => {
    h.llmEnabled = true;
    h.llmReply = "# 重试后成功";
    let calls = 0;
    h.chatImpl = async () => {
      calls++;
      if (calls === 1) throw new Error("LLM 503 transient");
      return "# 重试后成功";
    };

    const { task, events } = await run({}, { nodeRetryDelayMs: 0 });

    expect(task.status).toBe("done");
    expect(calls).toBe(2);
    expect(task.report).toBe("# 重试后成功");
    expect(task.steps.map((s) => s.role)).toEqual(["planner", "searcher", "analyzer", "writer"]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("writer 节点超时触发 attempt signal 中止并重试，第二次成功", async () => {
    h.llmEnabled = true;
    const seenSignals: (AbortSignal | undefined)[] = [];
    h.chatImpl = async (_m, opts) => {
      seenSignals.push(opts?.signal);
      if (seenSignals.length === 1) {
        return new Promise<string>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
        });
      }
      return "# 超时重试成功";
    };

    const { task } = await run({}, {
      nodeTimeoutMs: 20,
      maxNodeRetries: 1,
      nodeRetryDelayMs: 0,
    });

    expect(task.status).toBe("done");
    expect(task.report).toBe("# 超时重试成功");
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[0]?.aborted).toBe(true);
    expect(seenSignals[1]?.aborted).toBe(false);
  });

  it("持续 LLM 故障在有限重试后失败（不无限循环），错误信息保留且清理注册表", async () => {
    h.llmEnabled = true;
    h.chatImpl = async () => { throw new Error("模型持续故障"); };

    const { task, events } = await run({ id: "task_persistent_fail" }, {
      maxNodeRetries: 2,
      nodeRetryDelayMs: 0,
    });

    expect(task.status).toBe("failed");
    expect(h.chatCalls).toBe(3); // 1 initial + 2 retries
    expect(events.find((e) => e.type === "error")?.message).toBe("模型持续故障");
    expect(cancelTaskRun("task_persistent_fail")).toBe(false); // finally 已清理
    expect(task.versions).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it("AbortSignal 一路传到 chatComplete 的 opts.signal；取消后绝不重试且任务落为 failed", async () => {
    h.llmEnabled = true;
    const outer = new AbortController();
    h.chatImpl = async (_m, opts) => {
      return new Promise<string>((resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          reject(new Error("upstream fetch aborted"));
        }, { once: true });
        // 模拟上游 LLM 正常流式中途挂起
        void resolve;
      });
    };

    const taskId = "task_abort_to_llm";
    const pending = run({ id: taskId, maxSteps: 10 }, {
      signal: outer.signal,
      maxNodeRetries: 5,
      nodeRetryDelayMs: 0,
    });
    await vi.waitFor(() => expect(h.chatCalls).toBe(1));
    // 取消时 signal.reason 为 Error
    outer.abort(new Error("调用方取消"));
    const { task, events } = await pending;

    expect(task.status).toBe("failed");
    expect(h.chatCalls).toBe(1); // NEVER retry when aborted by signal
    expect(h.chatOpts[0]?.signal?.aborted).toBe(true);
    expect(events.find((e) => e.type === "error")?.message).toBe("调用方取消");
    expect(cancelTaskRun(taskId)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("外部 signal 以非 Error reason abort 时使用可读兜底取消文案", async () => {
    h.llmEnabled = true;
    const outer = new AbortController();
    h.chatImpl = async (_m, opts) => new Promise<string>((_r, reject) => {
      opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
    });

    const pending = run({}, { signal: outer.signal });
    await vi.waitFor(() => expect(h.chatCalls).toBe(1));
    outer.abort("non-error-cancel");
    const { task, events } = await pending;
    expect(task.status).toBe("failed");
    expect(events.find((e) => e.type === "error")?.message).toBe("Agent run cancelled");
  });

  it("运行中通过 cancelTaskRun(taskId) 取消：幂等、触发 AbortSignal、完成后清理无泄漏", async () => {
    h.llmEnabled = true;
    const taskId = "task_registry_cancel_live";
    h.chatImpl = async (_m, opts) => new Promise<string>((_r, reject) => {
      opts?.signal?.addEventListener("abort", () => reject(new Error("aborted by registry")), { once: true });
    });

    const events: AgentEvent[] = [];
    const pending = runTask(makeTask({ id: taskId }), async (e) => { events.push(e); });
    await vi.waitFor(() => expect(h.chatCalls).toBe(1));

    expect(cancelTaskRun(taskId)).toBe(true);
    expect(cancelTaskRun(taskId)).toBe(false); // idempotent second call
    await pending;

    expect(h.chatCalls).toBe(1);
    expect(cancelTaskRun(taskId)).toBe(false); // cleaned up, no leak
    expect(events.at(-1)).toMatchObject({ type: "error", message: "Agent run cancelled" });
  });

  it("预取消的 signal 在入口即终止，task.steps 为空且注册表清理", async () => {
    const outer = new AbortController();
    outer.abort(new Error("already cancelled"));
    const { task, events } = await run({ id: "task_pre_cancel" }, { signal: outer.signal });

    expect(task.status).toBe("failed");
    expect(task.steps).toEqual([]);
    expect(events).toEqual([{ type: "error", message: "already cancelled" }]);
    expect(cancelTaskRun("task_pre_cancel")).toBe(false);
  });

  it("非 Error 的非取消异常回退到 i18n failed 文案；条件扩展图超过 maxSteps 预算干净失败", async () => {
    h.externalMode = "string-throw";
    const strFail = await run({ template: "default" }, { maxNodeRetries: 0 });
    expect(strFail.task.status).toBe("failed");
    expect(strFail.events[0]).toEqual({ type: "error", message: t("agentReport.step.failed") });

    h.externalMode = "ok"; // 每次 1 个外部结果 -> 基础引用 1 < 2 -> 触发 expand_search 共 5 个节点访问
    const budgetFail = await run({ template: "competitive", maxSteps: 1 });
    expect(budgetFail.task.status).toBe("failed");
    expect(budgetFail.events.find((e) => e.type === "error")?.message).toMatch(/exceeded maxSteps/);
  });

  it("只启用 writer 且 maxSteps: 1 时跳过节点不占预算，writer 正常产出报告完成", async () => {
    const { task, events } = await run({ template: "default", agents: ["writer"], maxSteps: 1 });

    expect(task.status).toBe("done");
    expect(task.report).toBeTruthy();
    expect(task.steps.map((s) => s.role)).toEqual(["writer"]);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("取消路由 POST /api/agent/tasks/[id]/cancel", () => {
  it("显式取消接口鉴权、跨工作区拒绝、404 与幂等返回符合契约", async () => {
    const routePath = "@/app/api/agent/tasks/[id]/cancel/route";
    const guard = await import("@/lib/auth/guard");
    const spy = vi.spyOn(guard, "authorize");
    const task = createTask(
      { topic: "取消接口", outputFormat: "report", agents: ["planner"], maxSteps: 5 },
      "usr_ra_owner",
      "ws_ra_owner"
    );
    const params = { params: Promise.resolve({ id: task.id }) };

    try {
      spy.mockResolvedValueOnce({ error: new Response("unauth", { status: 401 }) } as never);
      const { POST } = await import(routePath);
      expect((await POST(new Request("http://x/api/agent/tasks/x/cancel"), params)).status).toBe(401);

      spy.mockResolvedValue({ user: { id: "usr_ra_owner", workspaceId: "ws_ra_owner", role: "editor" } } as never);
      const notFound = await POST(new Request("http://x"), { params: Promise.resolve({ id: "missing_task" }) });
      expect(notFound.status).toBe(404);
      expect((await notFound.json()).code).toBe("not_found");

      const otherWsTask = createTask(
        { topic: "别人任务", outputFormat: "report", agents: ["planner"], maxSteps: 5 },
        "usr_other_owner",
        "ws_other"
      );
      spy.mockResolvedValue({ user: { id: "usr_stranger", workspaceId: "ws_stranger", role: "editor" } } as never);
      const forbidden = await POST(new Request("http://x"), { params: Promise.resolve({ id: otherWsTask.id }) });
      expect(forbidden.status).toBe(403);

      // 本人 active run -> cancelled true，第二次 false；已完成任务 -> cancelled false
      const controller = registerTaskRun(task.id);
      spy.mockResolvedValue({ user: { id: "usr_ra_owner", workspaceId: "ws_ra_owner", role: "editor" } } as never);
      const okRes = await POST(new Request("http://x"), params);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({ ok: true, cancelled: true });
      expect(controller.signal.aborted).toBe(true);

      const second = await POST(new Request("http://x"), params);
      expect(await second.json()).toMatchObject({ ok: true, cancelled: false });

      // 同工作区成员可访问任务；任务从内存消失时回退本地 task 对象
      task.status = "done";
      saveTask(task);
      const doneRes = await POST(new Request("http://x"), params);
      expect(await doneRes.json()).toMatchObject({ ok: true, cancelled: false, task: { id: task.id } });
      expect(getTask(task.id)?.status).toBe("done");
    } finally {
      spy.mockRestore();
    }
  });
});
