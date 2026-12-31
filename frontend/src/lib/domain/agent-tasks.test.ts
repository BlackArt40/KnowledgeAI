import { describe, expect, it } from "vitest";
import type { AgentTask } from "@kai/shared/agent/types";
import { filterAgentTasks, plainSnippet, safeHttpUrl } from "./agent-tasks";

function task(over: Partial<AgentTask>): AgentTask {
  return {
    id: "t1",
    topic: "新能源市场",
    workspaceId: "ws1",
    outputFormat: "report",
    agents: [],
    maxSteps: 5,
    status: "done",
    steps: [],
    citations: [],
    outline: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as AgentTask;
}

describe("agent-tasks domain helpers", () => {
  const list = [
    task({ id: "a", topic: "AI 行业报告", status: "done", outputFormat: "report", report: "包含机器人数据" }),
    task({ id: "b", topic: "竞品对比", status: "failed", outputFormat: "ppt" }),
    task({ id: "c", topic: "年度规划", status: "running", outputFormat: "mindmap", kbName: "研发库" }),
  ];

  it("filters by status, format and query across topic/kb/report", () => {
    expect(filterAgentTasks(list, { query: "", status: "failed", format: "all" }).map((x) => x.id)).toEqual(["b"]);
    expect(filterAgentTasks(list, { query: "", status: "all", format: "mindmap" }).map((x) => x.id)).toEqual(["c"]);
    expect(filterAgentTasks(list, { query: "机器人", status: "all", format: "all" }).map((x) => x.id)).toEqual(["a"]);
    expect(filterAgentTasks(list, { query: "研发库", status: "all", format: "all" }).map((x) => x.id)).toEqual(["c"]);
    expect(filterAgentTasks(list, { query: "ai", status: "done", format: "ppt" })).toEqual([]);
  });

  it("strips markdown in plainSnippet and only allows http(s) citation links", () => {
    expect(plainSnippet("# 标题\n**加粗** [链接](https://x.test)")).toBe("标题 加粗 链接");
    expect(plainSnippet("a".repeat(100), 10)).toBe(`${"a".repeat(10)}…`);
    expect(safeHttpUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("内部知识库文档")).toBeNull();
  });
});
