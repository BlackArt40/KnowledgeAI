// queue handlers 的单测：五个 job handler 的入参校验、找不到实体、成功/失败路径，
// 以及 webhook 投递的 SSRF 拦截与状态记录。之前 25.9% 覆盖（100/135 行未覆盖）。
//
// handler 不直接导出，只能通过 registerAllHandlers 拿到注册表再逐个调用；
// 全部外部依赖用 vi.mock 顶掉，webhook 的网络投递用 stubGlobal("fetch") 拦。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const M = vi.hoisted(() => ({
  getDocument: vi.fn(),
  processDocInQueue: vi.fn(),
  runWithTraceId: vi.fn(),
  recordDoc: vi.fn(),
  recordAgent: vi.fn(),
  reportError: vi.fn(),
  loadDocFromDb: vi.fn(),
  loadTaskFromDb: vi.fn(),
  loadWebhookFromDb: vi.fn(),
  getTask: vi.fn(),
  saveTask: vi.fn(),
  runTask: vi.fn(),
  publishAgentEvent: vi.fn(),
  publishAgentEnd: vi.fn(),
  runWithUser: vi.fn(),
  getWebhookSubscription: vi.fn(),
  signWebhookPayload: vi.fn(),
  recordDelivery: vi.fn(),
  markDeliveryOutcome: vi.fn(),
  emitWebhookEvent: vi.fn(),
  resolveSafeUrl: vi.fn(),
  clearDoc: vi.fn(),
  clearKb: vi.fn(),
  isEmailEnabled: vi.fn(),
  sendResetEmail: vi.fn(),
  sendVerificationEmail: vi.fn(),
  findUserByEmail: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/observability/log", () => ({
  log: M.log,
  // email-send 会动态 import 它做脱敏，缺了会直接抛 "No redactText export"
  redactText: (s: string) => s,
}));
vi.mock("@/lib/kb/store", () => ({ getDocument: M.getDocument, processDocInQueue: M.processDocInQueue }));
vi.mock("@/lib/observability/trace", () => ({ runWithTraceId: M.runWithTraceId }));
vi.mock("@/lib/observability/metrics", () => ({ recordDoc: M.recordDoc, recordAgent: M.recordAgent }));
vi.mock("@/lib/observability/errors", () => ({ reportError: M.reportError }));
vi.mock("@/lib/db/hydrate", () => ({
  loadDocFromDb: M.loadDocFromDb,
  loadTaskFromDb: M.loadTaskFromDb,
  loadWebhookFromDb: M.loadWebhookFromDb,
}));
vi.mock("@/lib/agent/store", () => ({ getTask: M.getTask, saveTask: M.saveTask }));
vi.mock("@/lib/agent/orchestrator", () => ({ runTask: M.runTask }));
vi.mock("./index", () => ({ publishAgentEvent: M.publishAgentEvent, publishAgentEnd: M.publishAgentEnd }));
vi.mock("@/lib/models/context", () => ({ runWithUser: M.runWithUser }));
vi.mock("@/lib/webhooks/store", () => ({
  getWebhookSubscription: M.getWebhookSubscription,
  signWebhookPayload: M.signWebhookPayload,
  recordDelivery: M.recordDelivery,
  markDeliveryOutcome: M.markDeliveryOutcome,
  emitWebhookEvent: M.emitWebhookEvent,
}));
vi.mock("@/lib/security/ssrf", () => ({ resolveSafeUrl: M.resolveSafeUrl }));
vi.mock("@/lib/rag/vector-index", () => ({ clearDoc: M.clearDoc, clearKb: M.clearKb }));
vi.mock("@/lib/email", () => ({
  isEmailEnabled: M.isEmailEnabled,
  sendResetEmail: M.sendResetEmail,
  sendVerificationEmail: M.sendVerificationEmail,
}));
vi.mock("@/lib/auth/store", () => ({ findUserByEmail: M.findUserByEmail }));

import { registerAllHandlers } from "./handlers";
import type { JobHandler, JobQueue, JobType } from "./interface";

const handlers = new Map<string, JobHandler>();
registerAllHandlers({ registerHandler: (type: string, fn: JobHandler) => void handlers.set(type, fn) } as unknown as JobQueue);

const handler = (type: JobType): JobHandler => {
  const fn = handlers.get(type);
  if (!fn) throw new Error(`handler not registered: ${type}`);
  return fn;
};

beforeEach(() => {
  vi.clearAllMocks();
  // 默认透传包装器，让每个用例只关心 handler 自己的逻辑
  M.runWithTraceId.mockImplementation(async (_traceId: unknown, _name: string, fn: () => Promise<unknown>) => fn());
  M.runWithUser.mockImplementation(async (_userId: string, fn: () => Promise<unknown>) => fn());
  M.processDocInQueue.mockResolvedValue(undefined);
  M.loadDocFromDb.mockResolvedValue(false);
  M.loadTaskFromDb.mockResolvedValue(false);
  M.loadWebhookFromDb.mockResolvedValue(false);
  M.signWebhookPayload.mockResolvedValue("sig123");
  M.isEmailEnabled.mockReturnValue(true);
  M.findUserByEmail.mockReturnValue({ locale: "en" });
  M.emitWebhookEvent.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("registerAllHandlers", () => {
  it("注册全部五个 job 类型", () => {
    expect([...handlers.keys()].sort()).toEqual([
      "agent-run",
      "doc-process",
      "email-send",
      "index-cleanup",
      "webhook-deliver",
    ]);
  });
});

describe("doc-process", () => {
  it("缺 docId 时直接报错，不做任何加载", async () => {
    const res = await handler("doc-process")({});
    expect(res).toEqual({ ok: false, error: "Missing docId" });
    expect(M.loadDocFromDb).not.toHaveBeenCalled();
  });

  it("内存与数据库都找不到文档时报错", async () => {
    M.getDocument.mockReturnValue(undefined);

    const res = await handler("doc-process")({ docId: "doc_x" });

    expect(res).toEqual({ ok: false, error: "Document not found: doc_x" });
    expect(M.loadDocFromDb).toHaveBeenCalledWith("doc_x");
    expect(M.processDocInQueue).not.toHaveBeenCalled();
  });

  it("内存没有但数据库有时，回源后再处理", async () => {
    const doc = { id: "doc_1", status: "queued" };
    M.getDocument.mockReturnValueOnce(undefined).mockReturnValueOnce(doc);
    M.loadDocFromDb.mockResolvedValue(true);

    const res = await handler("doc-process")({ docId: "doc_1" });

    expect(res).toEqual({ ok: true, data: { docId: "doc_1" } });
    expect(M.processDocInQueue).toHaveBeenCalledWith("doc_1");
  });

  it("成功时记录 SLI 并把 traceId 透传下去", async () => {
    M.getDocument.mockReturnValue({ id: "doc_1" });

    const res = await handler("doc-process")({ docId: "doc_1", traceId: "tr-9" });

    expect(res.ok).toBe(true);
    expect(M.runWithTraceId).toHaveBeenCalledWith("tr-9", "doc-process", expect.any(Function));
    expect(M.recordDoc).toHaveBeenCalledWith(expect.any(Number), true);
    expect(M.reportError).not.toHaveBeenCalled();
  });

  it("处理抛错时标记失败并上报", async () => {
    M.getDocument.mockReturnValue({ id: "doc_1" });
    M.processDocInQueue.mockRejectedValue(new Error("解析失败"));

    const res = await handler("doc-process")({ docId: "doc_1" });

    expect(res).toEqual({ ok: false, error: "解析失败" });
    expect(M.recordDoc).toHaveBeenCalledWith(expect.any(Number), false);
    expect(M.reportError).toHaveBeenCalledWith(expect.any(Error), {
      source: "queue",
      context: "doc-process doc_1",
    });
  });

  it("抛出的不是 Error 时用兜底文案", async () => {
    M.getDocument.mockReturnValue({ id: "doc_1" });
    M.processDocInQueue.mockRejectedValue("字符串异常");

    expect(await handler("doc-process")({ docId: "doc_1" })).toEqual({ ok: false, error: "Unknown error" });
  });
});

describe("agent-run", () => {
  // handler 会就地改 task.status，所以每个用例都用全新对象，避免串状态
  const makeTask = () => ({
    id: "task_1",
    topic: "主题",
    workspaceId: "ws_1",
    status: "queued" as string,
    outputFormat: "report",
    durationMs: undefined as number | undefined,
  });

  it("缺 taskId 时报错", async () => {
    expect(await handler("agent-run")({})).toEqual({ ok: false, error: "Missing taskId" });
  });

  it("任务不存在时报错", async () => {
    M.getTask.mockReturnValue(undefined);
    expect(await handler("agent-run")({ taskId: "task_x" })).toEqual({
      ok: false,
      error: "Task not found: task_x",
    });
  });

  it("已完成的任务不重复跑（避免重复计费/覆盖报告）", async () => {
    M.getTask.mockReturnValue({ ...makeTask(), status: "done" });

    const res = await handler("agent-run")({ taskId: "task_1" });

    expect(res).toEqual({ ok: true, data: { taskId: "task_1", skipped: "done" } });
    expect(M.runTask).not.toHaveBeenCalled();
    expect(M.publishAgentEnd).not.toHaveBeenCalled();
  });

  it("内存没有但数据库有时，回源后执行", async () => {
    const task = makeTask();
    M.getTask.mockReturnValueOnce(undefined).mockReturnValueOnce(task);
    M.loadTaskFromDb.mockResolvedValue(true);
    M.runTask.mockResolvedValue(undefined);

    const res = await handler("agent-run")({ taskId: "task_1", userId: "usr_1" });

    expect(res.ok).toBe(true);
    expect(M.runTask).toHaveBeenCalled();
    expect(M.runWithUser).toHaveBeenCalledWith("usr_1", expect.any(Function));
  });

  it("成功时转发事件、保存任务、发完成 webhook 并关闭事件流", async () => {
    M.getTask.mockReturnValue(makeTask());
    M.runTask.mockImplementation(async (t: { status: string; durationMs?: number }, emit: (e: unknown) => Promise<void>) => {
      t.status = "done";
      t.durationMs = 42;
      await emit({ type: "step" });
    });

    const res = await handler("agent-run")({ taskId: "task_1", userId: "usr_1" });

    expect(res).toEqual({ ok: true, data: { taskId: "task_1" } });
    expect(M.publishAgentEvent).toHaveBeenCalledWith("task_1", { type: "step" });
    expect(M.saveTask).toHaveBeenCalled();
    expect(M.emitWebhookEvent).toHaveBeenCalledWith("ws_1", "agent.completed", expect.objectContaining({ taskId: "task_1", durationMs: 42 }));
    expect(M.recordAgent).toHaveBeenCalledWith(expect.any(Number), true);
    expect(M.publishAgentEnd).toHaveBeenCalledWith("task_1");
  });

  it("webhook 发送失败不影响任务成功", async () => {
    M.getTask.mockReturnValue(makeTask());
    M.runTask.mockImplementation(async (t: { status: string }) => {
      t.status = "done";
    });
    M.emitWebhookEvent.mockRejectedValue(new Error("hook down"));

    const res = await handler("agent-run")({ taskId: "task_1" });

    expect(res.ok).toBe(true);
    expect(M.log.warn).toHaveBeenCalled();
  });

  it("执行抛错时发 error 事件、记录失败，并仍然关闭事件流", async () => {
    M.getTask.mockReturnValue(makeTask());
    M.runTask.mockRejectedValue(new Error("LLM 超时"));

    const res = await handler("agent-run")({ taskId: "task_1" });

    expect(res).toEqual({ ok: false, error: "LLM 超时" });
    expect(M.publishAgentEvent).toHaveBeenCalledWith("task_1", { type: "error", message: "LLM 超时" });
    expect(M.reportError).toHaveBeenCalled();
    expect(M.recordAgent).toHaveBeenCalledWith(expect.any(Number), false);
    expect(M.emitWebhookEvent).not.toHaveBeenCalled(); // 没完成就不发完成事件
    expect(M.publishAgentEnd).toHaveBeenCalledWith("task_1");
  });
});

describe("index-cleanup", () => {
  it("docId + kbId 时清单篇", async () => {
    const res = await handler("index-cleanup")({ kbId: "kb_1", docId: "doc_1" });

    expect(res).toEqual({ ok: true });
    expect(M.clearDoc).toHaveBeenCalledWith("kb_1", "doc_1");
    expect(M.clearKb).not.toHaveBeenCalled();
  });

  it("只有 kbId 时清整库", async () => {
    await handler("index-cleanup")({ kbId: "kb_1" });

    expect(M.clearKb).toHaveBeenCalledWith("kb_1");
    expect(M.clearDoc).not.toHaveBeenCalled();
  });

  it("两者都没有时什么都不做", async () => {
    expect(await handler("index-cleanup")({})).toEqual({ ok: true });
    expect(M.clearDoc).not.toHaveBeenCalled();
    expect(M.clearKb).not.toHaveBeenCalled();
  });

  it("清理抛错时返回失败", async () => {
    M.clearKb.mockRejectedValue(new Error("index down"));

    expect(await handler("index-cleanup")({ kbId: "kb_1" })).toEqual({ ok: false, error: "index down" });
  });
});

describe("webhook-deliver", () => {
  const sub = { id: "whk_1", url: "https://hook.example/x", secret: "sec", active: true, workspaceId: "ws_1" };
  const payload = { event: "kb.ready", ts: 1, data: { kbId: "kb_1" } };

  it("缺参数时报错", async () => {
    expect(await handler("webhook-deliver")({})).toEqual({
      ok: false,
      error: "Missing subscriptionId/payload",
    });
  });

  it("订阅不存在时报错", async () => {
    M.getWebhookSubscription.mockReturnValue(undefined);

    expect(await handler("webhook-deliver")({ subscriptionId: "whk_x", payload })).toEqual({
      ok: false,
      error: "Subscription not found: whk_x",
    });
  });

  it("已停用的订阅直接跳过", async () => {
    M.getWebhookSubscription.mockReturnValue({ ...sub, active: false });

    const res = await handler("webhook-deliver")({ subscriptionId: "whk_1", payload });

    expect(res).toEqual({ ok: true, data: { skipped: "inactive" } });
  });

  it("投递前被判为内网地址时记录失败且不发请求", async () => {
    M.getWebhookSubscription.mockReturnValue(sub);
    M.resolveSafeUrl.mockRejectedValue(new Error("blocked"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await handler("webhook-deliver")({ subscriptionId: "whk_1", payload });

    expect(res).toEqual({ ok: false, error: "SSRF blocked" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(M.recordDelivery).toHaveBeenCalledWith(expect.objectContaining({
      subscriptionId: "whk_1",
      workspaceId: "ws_1",
      status: "error",
      detail: "目标地址被禁止（内网/回环）",
    }));
    expect(M.markDeliveryOutcome).toHaveBeenCalledWith("whk_1", false, "SSRF blocked");
  });

  it("2xx 时带上签名头并记为成功", async () => {
    M.getWebhookSubscription.mockReturnValue(sub);
    M.resolveSafeUrl.mockResolvedValue(new URL("https://hook.example/x"));
    const fetchMock = vi.fn(async () => new Response("ok", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await handler("webhook-deliver")({ subscriptionId: "whk_1", payload });

    expect(res).toEqual({ ok: true });
    const [target, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(target)).toBe("https://hook.example/x");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-KAI-Event"]).toBe("kb.ready");
    expect(headers["X-KAI-Signature"]).toBe("sha256=sig123");
    expect(headers["X-KAI-Delivery"]).toMatch(/^whk_[0-9a-f]{8}$/);
    expect(M.recordDelivery).toHaveBeenCalledWith(expect.objectContaining({ status: 202 }));
    expect(M.markDeliveryOutcome).toHaveBeenCalledWith("whk_1", true, undefined);
  });

  it("非 2xx 时记为失败并带上状态码", async () => {
    M.getWebhookSubscription.mockReturnValue(sub);
    M.resolveSafeUrl.mockResolvedValue(new URL("https://hook.example/x"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));

    const res = await handler("webhook-deliver")({ subscriptionId: "whk_1", payload });

    expect(res).toEqual({ ok: false, error: "HTTP 500" });
    expect(M.recordDelivery).toHaveBeenCalledWith(expect.objectContaining({ status: "error", detail: "HTTP 500" }));
    expect(M.markDeliveryOutcome).toHaveBeenCalledWith("whk_1", false, "HTTP 500");
  });

  it("网络异常时记为失败并保留原始信息", async () => {
    M.getWebhookSubscription.mockReturnValue(sub);
    M.resolveSafeUrl.mockResolvedValue(new URL("https://hook.example/x"));
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("ECONNRESET"))));

    const res = await handler("webhook-deliver")({ subscriptionId: "whk_1", payload });

    expect(res).toEqual({ ok: false, error: "ECONNRESET" });
    expect(M.markDeliveryOutcome).toHaveBeenCalledWith("whk_1", false, "ECONNRESET");
  });

  it("内存没有但数据库有订阅时回源", async () => {
    M.getWebhookSubscription.mockReturnValueOnce(undefined).mockReturnValueOnce(sub);
    M.loadWebhookFromDb.mockResolvedValue(true);
    M.resolveSafeUrl.mockResolvedValue(new URL("https://hook.example/x"));
    // 204 不能带 body（undici 会抛），所以传 null
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));

    expect((await handler("webhook-deliver")({ subscriptionId: "whk_1", payload })).ok).toBe(true);
    expect(M.loadWebhookFromDb).toHaveBeenCalledWith("whk_1");
  });
});

describe("email-send", () => {
  const base = { to: "user@example.com", url: "https://app/reset?t=1" };

  it("缺 to/url 时跳过", async () => {
    expect(await handler("email-send")({ to: "a@b.c" })).toEqual({
      ok: true,
      data: { skipped: "missing-params" },
    });
  });

  it("邮件通道未配置时跳过（不重试）", async () => {
    M.isEmailEnabled.mockReturnValue(false);

    expect(await handler("email-send")(base)).toEqual({ ok: true, data: { skipped: "no-mailer" } });
    expect(M.sendResetEmail).not.toHaveBeenCalled();
  });

  it("重置邮件成功时返回 ok，并带上收件人 locale", async () => {
    M.sendResetEmail.mockResolvedValue({ ok: true, code: 200 });

    const res = await handler("email-send")(base);

    expect(res).toEqual({ ok: true });
    expect(M.findUserByEmail).toHaveBeenCalledWith("user@example.com");
    expect(M.sendResetEmail).toHaveBeenCalledWith(base.to, base.url, "en");
    // PII：收件人邮箱不得进入结构化日志
    expect(M.log.info).toHaveBeenCalledWith({ kind: "reset", code: 200 }, "[queue] email-send ok");
    expect(JSON.stringify(M.log.info.mock.calls)).not.toContain("user@example.com");
  });

  it("验证邮件走另一套模板", async () => {
    M.sendVerificationEmail.mockResolvedValue({ ok: true });

    await handler("email-send")({ ...base, kind: "verify" });

    expect(M.sendVerificationEmail).toHaveBeenCalledWith(base.to, base.url, "en");
    expect(M.sendResetEmail).not.toHaveBeenCalled();
  });

  it("可重试失败（网络/429/5xx）返回失败让队列退避", async () => {
    M.sendResetEmail.mockResolvedValue({ ok: false, retryable: true, reason: "HTTP 503" });

    expect(await handler("email-send")(base)).toEqual({ ok: false, error: "HTTP 503" });
    expect(M.reportError).not.toHaveBeenCalled();
  });

  it("不可重试失败（4xx）上报后标记完成，避免白白重试", async () => {
    M.sendResetEmail.mockResolvedValue({ ok: false, retryable: false, reason: "收件人被拒绝" });

    expect(await handler("email-send")(base)).toEqual({ ok: true, data: { skipped: "non-retryable" } });
    expect(M.reportError).toHaveBeenCalledWith(expect.any(Error), { source: "queue", context: "email-send:reset" });
    expect(JSON.stringify(M.log.error.mock.calls)).not.toContain("user@example.com");
    expect(JSON.stringify(M.reportError.mock.calls)).not.toContain("user@example.com");
  });

  it("发送抛异常时返回失败并上报", async () => {
    M.sendResetEmail.mockRejectedValue(new Error("smtp 崩了"));

    expect(await handler("email-send")(base)).toEqual({ ok: false, error: "smtp 崩了" });
    expect(M.reportError).toHaveBeenCalledWith(expect.any(Error), {
      source: "queue",
      context: "email-send:reset",
    });
    expect(JSON.stringify(M.log.error.mock.calls)).not.toContain("user@example.com");
  });
});
