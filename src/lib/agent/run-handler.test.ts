// Regression (2026-10-09, Docker 多进程实机复现): with a separate BullMQ worker
// the web process's in-memory task copy stays at the queued snapshot - report /
// duration / versions only exist in the worker and travel in the `done` event
// payload. The SSE relay used to prefer the local copy, so the client rendered
// an empty report panel ("调研结果" never appeared) after every Docker run.
// The relay must prefer the event snapshot, with the local copy as fallback.
// Second case set (same day): the `error` frame must carry a stable `code` so
// the client can localize known failures (backpressure) and still show the raw
// message for everything else.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { bus, jobs, fail, meter } = vi.hoisted(() => ({
  bus: { emit: null as null | ((event: unknown) => void) },
  jobs: [] as { type: string; payload: Record<string, unknown> }[],
  fail: { enqueue: null as null | Error },
  meter: { calls: [] as string[] },
}));

vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: async () => ({
    id: "usr_owner",
    email: "owner@knowledgeai.dev",
    name: "Owner",
    role: "owner",
    workspaceId: "ws_default",
  }),
}));

vi.mock("@/lib/rate-limit", () => ({
  agentRateLimit: async () => ({ allowed: true }),
  rateLimitResponse: () => Response.json({ error: "rate limited" }, { status: 429 }),
}));

vi.mock("@/lib/queue", () => ({
  enqueue: async (type: string, payload: Record<string, unknown>) => {
    if (fail.enqueue) throw fail.enqueue;
    jobs.push({ type, payload });
    return "job_1";
  },
  subscribeAgentEvents: async (_taskId: string, cb: (event: unknown) => void) => {
    bus.emit = cb;
    return () => {};
  },
  QueueBackpressureError: class QueueBackpressureError extends Error {
    constructor(readonly depth = 0, readonly maxDepth = 0) {
      super(`队列积压已达上限（${depth}/${maxDepth}），拒绝新任务`);
    }
  },
}));

vi.mock("@/lib/usage/store", () => ({
  recordAgentTask: (workspaceId: string, userId?: string) => {
    meter.calls.push(`${workspaceId}:${userId ?? "-"}`);
  },
}));

// The store's write-through persistence is irrelevant here (and would need a
// live database) - keep the in-memory store real, stub the DB side.
vi.mock("@/lib/db/persist", () => ({
  persistTask: async () => {},
  deleteAgentTaskFromDb: async () => {},
}));

// KB 访问控制：覆盖 403 的两条分支（KB 不存在 / 无权访问）。
// 刻意不用 importOriginal——真实 getKb 会触发 kb store 的 seed()，进而入队
// doc-process，测试收尾时会撞上 EnvironmentTeardownError。
vi.mock("@/lib/kb/store", () => ({
  getKb: (id: string) => (id === "kb_locked" ? { id, name: "锁定库", settings: {} } : undefined),
}));

vi.mock("@/lib/team/store", () => ({
  canAccessKb: () => false,
}));

import { handleAgentRun } from "@/lib/agent/run-handler";
import { getTask, listTasks } from "@/lib/agent/store";

function runRequest(topic: string, extra: Record<string, unknown> = {}) {
  return new Request("http://localhost/api/agent/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic, outputFormat: "report", maxSteps: 2, template: "default", ...extra }),
  });
}

interface DonePayload {
  task?: { id: string; status?: string; report?: string; durationMs?: number };
}

interface ErrorPayload {
  code?: string;
  message?: string;
}

/** Read SSE frames until a frame of `type` arrives (the relay keeps the stream
 *  open, so a fixed timeout guards against a missing event). */
async function readJsonFrame<T>(res: Response, type: "done" | "error" | "step"): Promise<T> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const timeout = () => new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`${type} event not received: ${buffer}`)), 3000)
  );
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), timeout()]);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frame = buffer.split("\n\n").find((f) => f.includes(`"${type}"`));
      if (frame) {
        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (line) return JSON.parse(line.slice(5).trim()) as T;
      }
    }
    throw new Error(`stream closed before ${type}: ${buffer}`);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const readDonePayload = (res: Response) => readJsonFrame<DonePayload>(res, "done");

/** Wait until the SSE handler attached its bus subscription, then publish. */
async function emitOnBus(event: unknown): Promise<void> {
  await vi.waitFor(() => expect(bus.emit).not.toBeNull());
  const emit = bus.emit;
  if (!emit) throw new Error("event bus not attached");
  emit(event);
}

describe("agent run SSE 终态载荷（多进程）", () => {
  beforeEach(() => {
    bus.emit = null;
    jobs.length = 0;
    fail.enqueue = null;
    meter.calls.length = 0;
  });

  it("优先推送 worker 事件快照（本地副本仍是 queued 旧版）", async () => {
    const res = await handleAgentRun(runRequest("回归：终态快照优先"));
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    // The web process only has the queued snapshot it created itself.
    const taskId = jobs[0].payload.taskId as string;
    const local = getTask(taskId);
    expect(local?.status).toBe("queued");
    expect(local?.report).toBeUndefined();

    // The worker's final snapshot arrives on the bus after the run finished.
    const reading = readDonePayload(res);
    await emitOnBus({
      type: "done",
      task: { ...local, status: "done", report: "# 报告正文", durationMs: 1234 },
    });

    const payload = await reading;
    expect(payload.task?.report).toBe("# 报告正文");
    expect(payload.task?.status).toBe("done");
    expect(payload.task?.durationMs).toBe(1234);
    // 入队成功的任务计一次配额
    expect(meter.calls).toEqual(["ws_default:usr_owner"]);
  });

  it("事件缺少 task 时回退本地副本，不中断流", async () => {
    const res = await handleAgentRun(runRequest("回归：缺快照兜底"));

    const taskId = jobs[0].payload.taskId as string;
    const reading = readDonePayload(res);
    await emitOnBus({ type: "done" });

    const payload = await reading;
    expect(payload.task?.id).toBe(taskId);
  });

  it("入队被背压拒绝时下发可本地化的 code + 原始 message", async () => {
    const { QueueBackpressureError } = await import("@/lib/queue");
    fail.enqueue = new QueueBackpressureError(12, 12);

    const res = await handleAgentRun(runRequest("回归：队列繁忙"));
    const payload = await readJsonFrame<ErrorPayload>(res, "error");

    expect(payload.code).toBe("queue_busy");
    expect(payload.message).toContain("系统繁忙");
    expect(jobs).toHaveLength(0); // rejected before it reached the queue
    // The task is marked failed so the UI/history reflect the refusal.
    const task = listTasks("usr_owner", "ws_default").find((t) => t.topic === "回归：队列繁忙");
    expect(task?.status).toBe("failed");
    // 被背压拒绝 = 没进队列 = 不该扣配额
    expect(meter.calls).toEqual([]);
  });

  it("非背压的入队失败使用 queue_failed", async () => {
    fail.enqueue = new Error("redis exploded");

    const res = await handleAgentRun(runRequest("回归：入队失败"));
    const payload = await readJsonFrame<ErrorPayload>(res, "error");

    expect(payload.code).toBe("queue_failed");
    expect(payload.message).toBe("排队或执行失败");
    expect(meter.calls).toEqual([]);
  });

  it("SSE 空闲超过硬超时时下发 stream_timeout 并关流", async () => {
    vi.stubEnv("AGENT_STREAM_TIMEOUT_SECONDS", "1");
    try {
      const res = await handleAgentRun(runRequest("回归：SSE 超时"));
      const payload = await readJsonFrame<ErrorPayload>(res, "error");

      expect(payload.code).toBe("stream_timeout");
      expect(payload.message).toContain("等待超时");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 10_000);
});

describe("agent run 访问控制与事件转发", () => {
  beforeEach(() => {
    bus.emit = null;
    jobs.length = 0;
    fail.enqueue = null;
    meter.calls.length = 0;
  });

  it("kbId 不存在时 403，且不建任务", async () => {
    const res = await handleAgentRun(runRequest("访问控制：KB 不存在", { kbId: "kb_missing" }));

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: "无权访问该知识库",
      code: "forbidden",
    });
    expect(jobs).toEqual([]);
  });

  it("KB 存在但无权访问时 403", async () => {
    const res = await handleAgentRun(runRequest("访问控制：无权访问", { kbId: "kb_locked" }));

    expect(res.status).toBe(403);
    expect(jobs).toEqual([]);
  });

  it("step 事件原样转发给客户端", async () => {
    const res = await handleAgentRun(runRequest("转发：step"));
    const reading = readJsonFrame<{ step?: { role?: string; status?: string } }>(res, "step");

    await emitOnBus({
      type: "step",
      step: { role: "planner", name: "规划 Agent", status: "running", progress: 40, detail: "拆解中" },
    });

    const payload = await reading;
    expect(payload.step?.role).toBe("planner");
    expect(payload.step?.status).toBe("running");
  });

  it("error 事件原样转发 message", async () => {
    const res = await handleAgentRun(runRequest("转发：error"));
    const reading = readJsonFrame<ErrorPayload>(res, "error");

    await emitOnBus({ type: "error", message: "执行失败：模型超时" });

    const payload = await reading;
    expect(payload.message).toBe("执行失败：模型超时");
  });

  it("end 事件关闭 SSE 流", async () => {
    const res = await handleAgentRun(runRequest("转发：end"));
    const reader = res.body!.getReader();
    const drained = (async () => {
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    })();

    await emitOnBus({ type: "end" });

    await expect(
      Promise.race([
        drained,
        new Promise((_, reject) => setTimeout(() => reject(new Error("stream 未关闭")), 3000)),
      ])
    ).resolves.toBeUndefined();
  });
});

describe("agent run SSE 断开/取消联动任务中止", () => {
  beforeEach(() => {
    bus.emit = null;
    jobs.length = 0;
    fail.enqueue = null;
    meter.calls.length = 0;
  });

  it("request.signal abort 触发 cleanup 并中止注册表中的运行控制器", async () => {
    const { registerTaskRun, clearTaskRun } = await import("@/lib/agent/cancellation");
    const reqAbort = new AbortController();
    const req = new Request("http://localhost/api/agent/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "SSE request.signal 中止", outputFormat: "report" }),
      signal: reqAbort.signal,
    });
    await handleAgentRun(req);
    const task = listTasks("usr_owner", "ws_default").find((t) => t.topic === "SSE request.signal 中止")!;
    const runController = registerTaskRun(task.id);
    try {
      expect(runController.signal.aborted).toBe(false);
      reqAbort.abort();
      await vi.waitFor(() => expect(runController.signal.aborted).toBe(true));
    } finally {
      clearTaskRun(task.id, runController);
    }
  });

  it("客户端取消读取（reader.cancel / disconnect）中止任务运行", async () => {
    const { registerTaskRun, clearTaskRun } = await import("@/lib/agent/cancellation");
    const res = await handleAgentRun(runRequest("SSE reader.cancel 中止"));
    const taskId = jobs[0].payload.taskId as string;
    const runController = registerTaskRun(taskId);
    try {
      await res.body!.getReader().cancel();
      await vi.waitFor(() => expect(runController.signal.aborted).toBe(true));
    } finally {
      clearTaskRun(taskId, runController);
    }
  });

  it("SSE 超时时同时中止本进程内任务控制器", async () => {
    vi.stubEnv("AGENT_STREAM_TIMEOUT_SECONDS", "1");
    try {
      const { registerTaskRun, clearTaskRun } = await import("@/lib/agent/cancellation");
      const res = await handleAgentRun(runRequest("SSE 超时联动中止"));
      const taskId = jobs[0].payload.taskId as string;
      const runController = registerTaskRun(taskId);
      try {
        await readJsonFrame<ErrorPayload>(res, "error");
        await vi.waitFor(() => expect(runController.signal.aborted).toBe(true));
      } finally {
        clearTaskRun(taskId, runController);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 10_000);
});
