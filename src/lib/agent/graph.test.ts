// StateGraph 引擎的单元测试：入口校验、线性执行、禁用节点、条件边、
// 动态条件边、并行扇出 + join 屏障、环安全、maxSteps、describeGraph。
//
// 引擎是 agent 编排的核心，之前 0% 覆盖——这里锁住的是「状态怎么合并、事件
// 什么时候发、谁该等谁」这些不写下来就靠读代码猜的语义。
import { describe, expect, it } from "vitest";

import { GraphBuilder, describeGraph, runGraph, type GraphEvent } from "./graph";

type S = { [k: string]: unknown };

function collect() {
  const events: GraphEvent[] = [];
  return { events, emit: async (e: GraphEvent) => void events.push(e) };
}

describe("GraphBuilder", () => {
  it("build 前必须设置入口节点", () => {
    expect(() => new GraphBuilder().build()).toThrow("entry node not set");
  });

  it("入口节点必须真实注册过", () => {
    const builder = new GraphBuilder().addNode("a", "A", async () => ({})).setEntry("ghost");
    expect(() => builder.build()).toThrow('entry node "ghost" not found');
  });

  it("addNode / addEdge / setEntry 可链式调用", () => {
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({}))
      .addNode("b", "B", async () => ({}))
      .addEdge("a", "b")
      .setEntry("a")
      .build();

    expect([...graph.nodes.keys()]).toEqual(["a", "b"]);
    expect(graph.edges).toHaveLength(1);
    expect(graph.entry).toBe("a");
  });
});

describe("runGraph - 基本执行", () => {
  it("按边顺序执行节点，并把每个节点的局部更新合并进状态", async () => {
    const { events, emit } = collect();
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({ order: ["a"], fromA: 1 }))
      .addNode("b", "B", async (s) => ({ order: [...(s.order as string[]), "b"] }))
      .addNode("c", "C", async (s) => ({ order: [...(s.order as string[]), "c"] }))
      .addEdge("a", "b")
      .addEdge("b", "c")
      .setEntry("a")
      .build();

    const state = await runGraph(graph, {}, { emit });

    expect(state.order).toEqual(["a", "b", "c"]);
    expect(state.fromA).toBe(1);
    expect(events.map((e) => e.type)).toEqual([
      "node_start", "node_end",
      "node_start", "node_end",
      "node_start", "node_end",
      "graph_end",
    ]);
  });

  it("不传 emit 时不报错", async () => {
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({ ok: true }))
      .setEntry("a")
      .build();

    await expect(runGraph(graph, {})).resolves.toMatchObject({ ok: true });
  });

  it("禁用节点被跳过，但后继照常执行（skip 也会通知下游）", async () => {
    const { events, emit } = collect();
    const ran: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => {
        ran.push("a");
        return { order: ["a"] };
      })
      .addNode("b", "B", async () => {
        ran.push("b");
        return { order: ["b"] };
      })
      .addNode("c", "C", async (s) => {
        ran.push("c");
        return { order: [...(s.order as string[]), "c"] };
      })
      .addEdge("a", "b")
      .addEdge("b", "c")
      .setEntry("a")
      .build();

    const state = await runGraph(graph, {}, { enabledNodes: new Set(["a", "c"]), emit });

    expect(ran).toEqual(["a", "c"]);
    expect(state.order).toEqual(["a", "c"]);
    expect(events.filter((e) => e.type === "node_skip").map((e) => e.nodeId)).toEqual(["b"]);
  });

  it("环不会无限执行（visited 保证每个节点只跑一次）", async () => {
    const runs: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => {
        runs.push("a");
        return {};
      })
      .addNode("b", "B", async () => {
        runs.push("b");
        return {};
      })
      .addEdge("a", "b")
      .addEdge("b", "a")
      .setEntry("a")
      .build();

    await runGraph(graph, {});

    expect(runs).toEqual(["a", "b"]);
  });

  it("超过 maxSteps 时抛错（防环兜底）", async () => {
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({}))
      .addNode("b", "B", async () => ({}))
      .addEdge("a", "b")
      .setEntry("a")
      .build();

    await expect(runGraph(graph, {}, { maxSteps: 0 })).rejects.toThrow(/exceeded maxSteps/);
  });
});

describe("runGraph - 分支与并行", () => {
  it("条件边用 cond 的返回值决定目标，边声明的 to 不参与", async () => {
    const { events, emit } = collect();
    const runs: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("start", "Start", async () => ({ path: "deep" }))
      .addNode("fast", "Fast", async () => ({ hit: "fast" }))
      .addNode("deep", "Deep", async () => ({ hit: "deep" }))
      // to 写 fast，但 cond 返回 deep —— 引擎只看 cond
      .addEdge("start", "fast", (s) => (s.path === "deep" ? "deep" : "fast"))
      .setEntry("start")
      .build();

    const state = await runGraph(graph, {}, {
      emit: async (e) => {
        if (e.type === "node_start" && e.nodeId) runs.push(e.nodeId);
        await emit(e);
      },
    });

    expect(runs).toEqual(["start", "deep"]);
    expect(state.hit).toBe("deep");
    const branch = events.find((e) => e.type === "branch");
    expect(branch?.targets).toEqual(["deep"]);
  });

  it("cond 返回 null 时不再继续（停在当前节点）", async () => {
    const runs: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("start", "Start", async () => ({}))
      .addNode("next", "Next", async () => ({}))
      .addEdge("start", "next", () => null)
      .setEntry("start")
      .build();

    await runGraph(graph, {}, {
      emit: async (e) => {
        if (e.type === "node_start" && e.nodeId) runs.push(e.nodeId);
      },
    });

    expect(runs).toEqual(["start"]);
  });

  it("addConditionalEdge 支持运行时动态目标（单个与数组）", async () => {
    const graph = new GraphBuilder<S>()
      .addNode("start", "Start", async () => ({}))
      .addNode("x", "X", async () => ({ x: 1 }))
      .addNode("y", "Y", async () => ({ y: 1 }))
      .addConditionalEdge("start", () => ["x", "y"])
      .setEntry("start")
      .build();

    const state = await runGraph(graph, {});

    expect(state).toMatchObject({ x: 1, y: 1 });

    const { events, emit } = collect();
    const single = new GraphBuilder<S>()
      .addNode("start", "Start", async () => ({}))
      .addNode("x", "X", async () => ({ x: 1 }))
      .addConditionalEdge("start", () => "x")
      .setEntry("start")
      .build();
    await runGraph(single, {}, { emit });
    expect(events.some((e) => e.type === "parallel_start")).toBe(false);
  });

  it("并行扇出：两个分支同时跑，join 节点等齐两者后才执行", async () => {
    const { events, emit } = collect();
    const order: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("start", "Start", async () => {
        order.push("start");
        return {};
      })
      .addNode("left", "Left", async () => {
        order.push("left");
        return { left: 1 };
      })
      .addNode("right", "Right", async () => {
        order.push("right");
        return { right: 2 };
      })
      .addNode("join", "Join", async (s) => {
        order.push("join");
        return { sum: (s.left as number) + (s.right as number) };
      })
      .addEdge("start", "left")
      .addEdge("start", "right")
      .addEdge("left", "join")
      .addEdge("right", "join")
      .setEntry("start")
      .build();

    const state = await runGraph(graph, {}, { emit });

    expect(state.sum).toBe(3);
    expect(order[0]).toBe("start");
    expect(order[order.length - 1]).toBe("join");
    expect(order.filter((o) => o === "join")).toHaveLength(1);
    expect(events.filter((e) => e.type === "parallel_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "parallel_end")).toHaveLength(1);
  });
  it("join 会等待仍在运行的前驱（已 visited 但未完成）", async () => {
    const order: string[] = [];
    let releaseSlow = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const graph = new GraphBuilder<S>()
      .addNode("start", "Start", async () => ({}))
      .addNode("fast", "Fast", async () => {
        order.push("fast");
        return { fast: 1 };
      })
      .addNode("slow", "Slow", async () => {
        await slowGate;
        order.push("slow");
        return { slow: 1 };
      })
      .addNode("join", "Join", async (s) => {
        order.push("join");
        return { sum: (s.fast as number) + (s.slow as number) };
      })
      .addEdge("start", "fast")
      .addEdge("start", "slow")
      .addEdge("fast", "join")
      .addEdge("slow", "join")
      .setEntry("start")
      .build();

    const pending = runGraph(graph, {});
    // fast 先完成；此时 slow 已开始但没结束 —— join 必须继续等，而不是提前跑
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["fast"]);
    releaseSlow();

    const state = await pending;

    expect(state.sum).toBe(2);
    expect(order).toEqual(["fast", "slow", "join"]);
  });
});

describe("describeGraph", () => {
  it("导出节点与边（含 conditional 标记与动态条件边占位）", () => {
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({}))
      .addNode("b", "B", async () => ({}))
      .addEdge("a", "b")
      .addEdge("b", "a", () => null)
      .addConditionalEdge("b", () => "a")
      .setEntry("a")
      .build();

    const described = describeGraph(graph);

    expect(described.nodes).toEqual([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]);
    expect(described.edges).toContainEqual({ from: "a", to: "b", conditional: false });
    // 带 cond 的普通边保留声明的 to
    expect(described.edges).toContainEqual({ from: "b", to: "a", conditional: true });
    // addConditionalEdge 的目标由运行时决定，导出成占位节点
    expect(described.edges).toContainEqual({ from: "b", to: "(conditional)", conditional: true });
  });
});
