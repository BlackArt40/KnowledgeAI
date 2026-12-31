// StateGraph 引擎的单元测试：入口校验、线性执行、禁用节点、条件边、
// 动态条件边、并行扇出 + join 屏障、环安全、maxSteps、describeGraph。
//
// 引擎是 agent 编排的核心，之前 0% 覆盖——这里锁住的是「状态怎么合并、事件
// 什么时候发、谁该等谁」这些不写下来就靠读代码猜的语义。
import { describe, expect, it, vi } from "vitest";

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

  it("maxSteps 预算只统计实际执行的节点，角色跳过不消耗预算", async () => {
    const runs: string[] = [];
    const { events, emit } = collect();
    const graph = new GraphBuilder<S>()
      .addNode("planner", "Planner", async () => { runs.push("planner"); return {}; })
      .addNode("searcher", "Searcher", async () => { runs.push("searcher"); return {}; })
      .addNode("writer", "Writer", async () => { runs.push("writer"); return { ok: true }; })
      .addEdge("planner", "searcher")
      .addEdge("searcher", "writer")
      .setEntry("planner")
      .build();

    const state = await runGraph(graph, {}, { enabledNodes: new Set(["writer"]), maxSteps: 1, emit });

    expect(runs).toEqual(["writer"]);
    expect(state.ok).toBe(true);
    expect(events.filter((e) => e.type === "node_skip").map((e) => e.nodeId)).toEqual(["planner", "searcher"]);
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

describe("runGraph - 超时、有限重试与取消信号", () => {
  it("节点超时会中止 attempt signal 并按 maxRetries 重试，第二次成功后清理所有定时器", async () => {
    vi.useFakeTimers();
    try {
      const signals: (AbortSignal | undefined)[] = [];
      let attempts = 0;
      const graph = new GraphBuilder<S>()
        .addNode("flaky", "Flaky", async (_s, _emit, ctx) => {
          attempts++;
          signals.push(ctx?.signal);
          if (attempts === 1) {
            // Ignore outer timeout race rejection by hanging forever; only abort signal notifies us.
            await new Promise<void>((resolve, reject) => {
              ctx?.signal?.addEventListener("abort", () => reject(ctx.signal?.reason), { once: true });
            });
          }
          return { done: true };
        })
        .setEntry("flaky")
        .build();

      const pending = runGraph(graph, {}, {
        nodeTimeoutMs: 30,
        maxRetries: 1,
        retryDelayMs: 5,
      });
      await vi.advanceTimersByTimeAsync(50);
      const state = await pending;

      expect(state.done).toBe(true);
      expect(attempts).toBe(2);
      expect(signals[0]?.aborted).toBe(true); // timeout aborted first attempt's signal
      expect(signals[1]?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("忽略超时 signal 的节点也会被超时 race 切断；重试耗尽后抛出清晰超时错误", async () => {
    let attempts = 0;
    const graph = new GraphBuilder<S>()
      .addNode("hang", "Hang", async () => {
        attempts++;
        return new Promise<Partial<S>>(() => {}); // never settles
      })
      .setEntry("hang")
      .build();

    await expect(runGraph(graph, {}, {
      nodeTimeoutMs: 15,
      maxRetries: 2,
      retryDelayMs: 0,
    })).rejects.toThrow(/node "hang" timed out after 15ms/);
    expect(attempts).toBe(3); // 1 initial + 2 retries
  });

  it("普通瞬时错误按有限次数重试；maxRetries 截断负数/小数，maxRetries=0 不重试", async () => {
    let attempts = 0;
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => {
        attempts++;
        if (attempts < 3) throw new Error("transient boom");
        return { ok: true };
      })
      .setEntry("a")
      .build();

    await expect(runGraph(graph, {}, { maxRetries: 0, retryDelayMs: 0 })).rejects.toThrow("transient boom");
    expect(attempts).toBe(1);

    attempts = 0;
    await expect(runGraph(graph, {}, { maxRetries: 2.9, retryDelayMs: 10 })).resolves.toMatchObject({ ok: true });
    expect(attempts).toBe(3);

    attempts = 0;
    await expect(runGraph(graph, {}, { maxRetries: -5, retryDelayMs: 0 })).rejects.toThrow("transient boom");
    expect(attempts).toBe(1);
  });

  it("环境变量 AGENT_NODE_TIMEOUT_MS / AGENT_NODE_MAX_RETRIES 提供默认值", async () => {
    vi.stubEnv("AGENT_NODE_TIMEOUT_MS", "15");
    vi.stubEnv("AGENT_NODE_MAX_RETRIES", "0");
    try {
      let attempts = 0;
      const graph = new GraphBuilder<S>()
        .addNode("slow", "Slow", async () => {
          attempts++;
          return new Promise<Partial<S>>(() => {});
        })
        .setEntry("slow")
        .build();
      await expect(runGraph(graph, {})).rejects.toThrow(/timed out after 15ms/);
      expect(attempts).toBe(1);

      // 非法 env 回退内置默认（maxRetries 非法 -> 1，timeout 非法 -> 120s 用 node option 覆盖为 15ms 保持快）
      vi.stubEnv("AGENT_NODE_TIMEOUT_MS", "-10");
      vi.stubEnv("AGENT_NODE_MAX_RETRIES", "1.5");
      attempts = 0;
      const retryGraph = new GraphBuilder<S>()
        .addNode("fail", "Fail", async () => { attempts++; throw new Error("always"); })
        .setEntry("fail")
        .build();
      await expect(runGraph(retryGraph, {})).rejects.toThrow("always");
      expect(attempts).toBe(2); // env 1.5 invalid -> default 1 retry -> 2 attempts
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("节点级 options 与 runGraph.nodeOptions 覆盖全局策略，auxiliary 节点不受 enabledNodes 过滤", async () => {
    const ran: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("role_off", "Off", async () => { ran.push("role_off"); return {}; })
      .addNode("aux", "Aux", async () => { ran.push("aux"); return {}; }, { auxiliary: true })
      .addNode("custom", "Custom", async () => {
        ran.push("custom");
        return new Promise<Partial<S>>(() => {});
      }, { timeoutMs: 500, maxRetries: 3 })
      .addEdge("aux", "custom")
      .addEdge("aux", "role_off")
      .setEntry("aux")
      .build();

    await expect(runGraph(graph, {}, {
      enabledNodes: new Set(["custom"]),
      nodeOptions: { custom: { timeoutMs: 12, maxRetries: 0, retryDelayMs: 0 } },
    })).rejects.toThrow('node "custom" timed out after 12ms');

    expect(ran).toContain("aux");
    expect(ran).not.toContain("role_off");

    // node.options 自身 timeout/maxRetries 生效（未被 nodeOptions 覆盖时）
    let nodeAttempts = 0;
    const nodeOptGraph = new GraphBuilder<S>()
      .addNode("n", "N", async () => { nodeAttempts++; return new Promise<Partial<S>>(() => {}); }, { timeoutMs: 10, maxRetries: 1 })
      .setEntry("n")
      .build();
    await expect(runGraph(nodeOptGraph, {}, { retryDelayMs: 0 })).rejects.toThrow(/timed out after 10ms/);
    expect(nodeAttempts).toBe(2);
  });

  it("AbortSignal 取消绝不重试，并中止正在执行的节点与退避等待", async () => {
    // 1. 节点执行期间取消：signal 传给节点且立即拒绝
    const outer = new AbortController();
    let attempts = 0;
    const runningGraph = new GraphBuilder<S>()
      .addNode("wait", "Wait", async (_s, _e, ctx) => {
        attempts++;
        await new Promise<void>((resolve, reject) => {
          ctx?.signal?.addEventListener("abort", () => reject(ctx.signal?.reason), { once: true });
        });
        return {};
      })
      .setEntry("wait")
      .build();
    const p1 = runGraph(runningGraph, {}, { signal: outer.signal, maxRetries: 5, retryDelayMs: 0 });
    setTimeout(() => outer.abort(new Error("user cancelled")), 10);
    await expect(p1).rejects.toThrow("user cancelled");
    expect(attempts).toBe(1);

    // 2. 重试退避期间取消：退避定时器被清理，不会执行第二次
    const outer2 = new AbortController();
    let retryAttempts = 0;
    const failFast = new GraphBuilder<S>()
      .addNode("fail", "Fail", async () => { retryAttempts++; throw new Error("transient"); })
      .setEntry("fail")
      .build();
    const p2 = runGraph(failFast, {}, { signal: outer2.signal, maxRetries: 3, retryDelayMs: 60_000 });
    setTimeout(() => outer2.abort("string abort reason"), 15);
    await expect(p2).rejects.toThrow("StateGraph: run aborted"); // non-Error reason fallback
    expect(retryAttempts).toBe(1);
  });

  it("预先 abort 的 signal 不执行任何节点，并在 cond 中止时阻断后续目标", async () => {
    const controller = new AbortController();
    controller.abort(new Error("pre aborted"));
    let ran = 0;
    const graph = new GraphBuilder<S>().addNode("a", "A", async () => { ran++; return {}; }).setEntry("a").build();
    await expect(runGraph(graph, {}, { signal: controller.signal })).rejects.toThrow("pre aborted");
    expect(ran).toBe(0);

    // 在 node_end emit 或 cond 中触发 abort 时，后续调度立即终止
    const mid = new AbortController();
    const midGraph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({ v: 1 }))
      .addNode("b", "B", async () => ({ ranB: true }))
      .addEdge("a", "b", (s) => {
        mid.abort(new Error("abort inside cond"));
        return s.v ? "b" : null;
      })
      .addEdge("a", "b", () => "b")
      .setEntry("a")
      .build();
    await expect(runGraph(midGraph, {}, {
      signal: mid.signal,
      emit: async () => {},
    })).rejects.toThrow("abort inside cond");

    // node_end 后立即 abort 也会阻止后继执行
    const afterNode = new AbortController();
    const afterGraph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({}))
      .addNode("b", "B", async () => ({}))
      .addEdge("a", "b")
      .setEntry("a")
      .build();
    await expect(runGraph(afterGraph, {}, {
      signal: afterNode.signal,
      emit: async (e) => { if (e.type === "node_end") afterNode.abort(new Error("stop after node")); },
    })).rejects.toThrow("stop after node");

    // cond 中止 signal 且返回 null：notifySuccessors 空目标正常返回后由入口后检查兜底抛出
    const tailAbort = new AbortController();
    const tailGraph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({}))
      .addNode("b", "B", async () => ({}))
      .addEdge("a", "b", () => { tailAbort.abort(new Error("abort in tail cond")); return null; })
      .setEntry("a")
      .build();
    await expect(runGraph(tailGraph, {}, { signal: tailAbort.signal })).rejects.toThrow("abort in tail cond");
  });

  it("图结束时若已 abort（emit graph_end 前抛错）不发送 graph_end", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const graph = new GraphBuilder<S>()
      .addNode("a", "A", async () => ({}))
      .setEntry("a")
      .build();
    await expect(runGraph(graph, {}, {
      signal: controller.signal,
      emit: async (e) => {
        events.push(e.type);
        if (e.type === "node_end") controller.abort(new Error("abort before graph_end"));
      },
    })).rejects.toThrow("abort before graph_end");
    expect(events).not.toContain("graph_end");
  });
});

describe("outer abort prompt rejection", () => {
  it("外层 abort 在节点忽略 signal 永久挂起时也立即拒绝且不重试", async () => {
    let calls = 0;
    const graph = new GraphBuilder()
      .addNode("hang", "hang", async () => {
        calls++;
        return new Promise(() => {});
      })
      .setEntry("hang")
      .build();
    const outer = new AbortController();
    const started = Date.now();
    setTimeout(() => outer.abort(new Error("immediate cancel")), 20);
    await expect(
      runGraph(graph, {}, { signal: outer.signal, maxRetries: 3, retryDelayMs: 0, nodeTimeoutMs: 60_000 })
    ).rejects.toThrow("immediate cancel");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toBe(1);
  });
});
