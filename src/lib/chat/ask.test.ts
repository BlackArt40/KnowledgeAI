// Regression lock for #102: a generation that produces zero tokens must end as
// an `error` frame, must NOT persist an empty assistant message and must NOT be
// counted against the billing meter. Before the fix the provider's failure was
// swallowed in chatStream, so the route happily sent `done` with empty content.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  generateStream: vi.fn(),
  retrieve: vi.fn(async () => [] as unknown[]),
  suggestFollowUps: vi.fn(async () => [] as string[]),
  recordQa: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock("@/lib/rag/generator", () => ({ generateStream: mocks.generateStream }));
vi.mock("@/lib/rag/retriever", () => ({ retrieve: mocks.retrieve }));
vi.mock("@/lib/rag/conversation-context", () => ({ suggestFollowUps: mocks.suggestFollowUps }));
vi.mock("@/lib/billing/store", () => ({ recordQa: mocks.recordQa }));
vi.mock("@/lib/obs/errors", () => ({ reportError: mocks.reportError }));

import { handleChatRequest } from "./ask";
import { listConversations, createConversation, addMessage, setConversationShared, getConversation } from "./store";
import { createKb } from "@/lib/kb/store";
import { findUserByEmail, seed as seedUsers } from "@/lib/auth/store";
import { createToken } from "@/lib/auth/session";
import type { ApiTraceHandle } from "@/lib/obs/trace";

const STORE_KEYS = [
  "__KAI_CHAT_STORE__",
  "__KAI_KB_STORE__",
  "__KAI_USER_STORE__",
  "__KAI_TEAM_STORE__",
  "__KAI_WORKSPACE_STORE__",
  "__KAI_RATE_RECENT__",
  "__KAI_RATE_STATS__",
  "__KAI_NOTIF_STORE__",
  "__KAI_AUDIT_STORE__",
] as const;

beforeEach(() => {
  for (const key of STORE_KEYS) delete (globalThis as Record<string, unknown>)[key];
  seedUsers();
  vi.clearAllMocks();
  mocks.retrieve.mockResolvedValue([]);
  mocks.suggestFollowUps.mockResolvedValue([]);
});

interface Harness {
  kbId: string;
  userId: string;
  req: Request;
  trace: ApiTraceHandle;
}

async function harness(signal?: AbortSignal): Promise<Harness> {
  const kb = createKb({ name: "空回答测试", desc: "" }, "usr_owner");
  const user = findUserByEmail("owner@knowledgeai.dev");
  if (!user) throw new Error("seed user missing");
  const token = await createToken({ id: user.id, email: user.email, name: user.name, role: user.role }, 60);
  const req = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `kai-token=${token}` },
    body: JSON.stringify({ kbId: kb.id, query: "向量检索怎么实现？" }),
    ...(signal ? { signal } : {}),
  });
  const trace: ApiTraceHandle = {
    traceId: "trace_test",
    end: vi.fn<(status?: number, err?: unknown) => void>(),
  };
  return { kbId: kb.id, userId: user.id, req, trace };
}

describe("handleChatRequest failure paths", () => {
  it("emits empty_response instead of an empty done, without persisting or billing", async () => {
    mocks.generateStream.mockImplementation(async function* () {
      /* provider failed before the first token */
    });
    const { kbId, userId, req, trace } = await harness();

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const body = await res.text();
    expect(body).toContain('"type":"sources"');
    expect(body).toContain('"type":"error"');
    expect(body).toContain('"code":"empty_response"');
    expect(body).not.toContain('"type":"done"');

    // Billing / follow-up suggestions must not run for a failed answer.
    expect(mocks.recordQa).not.toHaveBeenCalled();
    expect(mocks.suggestFollowUps).not.toHaveBeenCalled();
    expect(mocks.reportError).toHaveBeenCalledTimes(1);

    // Trace records the failure (the finally's 200 is a no-op in the real handle).
    expect(trace.end).toHaveBeenCalledWith(500, expect.any(Error));

    // Only the user question is kept: no blank assistant bubble in history.
    const [conv] = listConversations(kbId, userId);
    expect(conv.messages.map((m) => m.role)).toEqual(["user"]);
  });

  it("still streams a normal answer and bills it once", async () => {
    mocks.generateStream.mockImplementation(async function* () {
      yield { type: "token" as const, text: "向量检索基于" };
      yield { type: "token" as const, text: "嵌入相似度。" };
      return { text: "向量检索基于嵌入相似度。", citations: [] };
    });
    const { kbId, userId, req, trace } = await harness();

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    const body = await res.text();

    expect(body).toContain('"type":"token"');
    expect(body).toContain('"type":"done"');
    expect(body).not.toContain('"type":"error"');

    expect(mocks.recordQa).toHaveBeenCalledTimes(1);
    expect(mocks.recordQa).toHaveBeenCalledWith(userId, expect.any(String));

    const [conv] = listConversations(kbId, userId);
    expect(conv.messages).toHaveLength(2);
    expect(conv.messages[1]).toMatchObject({ role: "assistant", content: "向量检索基于嵌入相似度。" });
  });
});

describe("shared conversation permission boundary (C3)", () => {
  it("非 owner 对共享会话触发 regenerate 返回 403，且不删除他人回答", async () => {
    const kb = createKb({ name: "共享越权测试", desc: "" }, "usr_owner");
    const conv = createConversation(kb.id, "共享会话", "usr_owner", "ws_default");
    addMessage(conv.id, { role: "user", content: "原问题" });
    const assistant = addMessage(conv.id, { role: "assistant", content: "原回答" })!;
    setConversationShared(conv.id, true);

    // editor@knowledgeai.dev 与 owner 同 workspace，且非私有 KB 默认可 view
    const intruder = findUserByEmail("editor@knowledgeai.dev");
    if (!intruder) throw new Error("seed user missing");
    const token = await createToken({ id: intruder.id, email: intruder.email, name: intruder.name, role: intruder.role }, 60);
    const req = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `kai-token=${token}` },
      body: JSON.stringify({ kbId: kb.id, conversationId: conv.id, query: "重答一次", regenerate: true }),
    });
    const trace: ApiTraceHandle = { traceId: "trace_c3", end: vi.fn() };

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    expect(res.status).toBe(403);

    // owner 的回答必须原封不动（内存 store 未被 pop，也不会触发 DB 删除）
    const after = getConversation(conv.id);
    expect(after?.messages.map((m) => m.id)).toEqual([conv.messages[0].id, assistant.id]);
    expect(after?.messages[1]).toMatchObject({ role: "assistant", content: "原回答" });
  });

  it("owner 对自己的会话 regenerate 仍然放行", async () => {
    mocks.generateStream.mockImplementation(async function* () {
      yield { type: "token" as const, text: "新回答。" };
      return { text: "新回答。", citations: [] };
    });
    const kb = createKb({ name: "owner重答测试", desc: "" }, "usr_owner");
    const conv = createConversation(kb.id, "own conv", "usr_owner", "ws_default");
    addMessage(conv.id, { role: "user", content: "问题" });
    addMessage(conv.id, { role: "assistant", content: "旧回答" });

    const owner = findUserByEmail("owner@knowledgeai.dev");
    if (!owner) throw new Error("seed user missing");
    const token = await createToken({ id: owner.id, email: owner.email, name: owner.name, role: owner.role }, 60);
    const req = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `kai-token=${token}` },
      body: JSON.stringify({ kbId: kb.id, conversationId: conv.id, query: "问题", regenerate: true }),
    });
    const trace: ApiTraceHandle = { traceId: "trace_c3b", end: vi.fn() };

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    expect(res.status).toBe(200);
    // regenerate：旧回答被 pop，不重复添加 user 消息
    const after = getConversation(conv.id);
    expect(after?.messages.map((m) => m.role)).toEqual(["user"]);
  });
});

describe("SSE 稳定性：空闲超时与客户端断开", () => {
  /** 产出一片 token 后挂起，直到 signal 被中止才抛 AbortError（模拟上游 LLM）。 */
  function pendingStream(capture: (signal: AbortSignal | undefined) => void) {
    return async function* (
      _query: string,
      _chunks: unknown,
      _history: unknown,
      _temperature: number,
      _images: unknown,
      signal?: AbortSignal
    ) {
      capture(signal);
      yield { type: "token" as const, text: "部分回答。" };
      await new Promise((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true }
        );
      });
    };
  }

  it("空闲超时：下发 error(stream_timeout) 收尾，保留部分回答且不误报 500", async () => {
    vi.stubEnv("CHAT_STREAM_TIMEOUT_SECONDS", "1");
    let captured: AbortSignal | undefined;
    mocks.generateStream.mockImplementation(pendingStream((s) => (captured = s)));
    try {
      const { kbId, userId, req, trace } = await harness();
      const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
      const body = await res.text();

      expect(res.headers.get("x-accel-buffering")).toBe("no");
      expect(body).toContain('"code":"stream_timeout"');
      expect(body).not.toContain('"type":"done"');
      // 超时必须中止上游 fetch，而不是让生成继续跑。
      expect(captured?.aborted).toBe(true);
      // 超时是有序收尾：不当作 provider 故障上报，trace 仍是 200。
      expect(mocks.reportError).not.toHaveBeenCalled();
      expect(trace.end).toHaveBeenCalledWith(200);
      // 用户已经看到的部分回答照常落库。
      const [conv] = listConversations(kbId, userId);
      expect(conv.messages[1]).toMatchObject({ role: "assistant", content: "部分回答。" });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 10_000);

  it("客户端断开：中止上游生成，不再发起追问，也不上报错误", async () => {
    let captured: AbortSignal | undefined;
    mocks.generateStream.mockImplementation(pendingStream((s) => (captured = s)));
    const ac = new AbortController();
    const { kbId, userId, req, trace } = await harness(ac.signal);

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    const bodyPromise = res.text();
    await vi.waitFor(() => expect(captured).toBeDefined());
    ac.abort();
    const body = await bodyPromise;

    expect(captured?.aborted).toBe(true);
    expect(body).not.toContain('"type":"error"');
    expect(body).not.toContain('"type":"done"');
    expect(mocks.reportError).not.toHaveBeenCalled();
    expect(trace.end).toHaveBeenCalledWith(200);
    // 断开后不再为追问额外调用一次 LLM。
    expect(mocks.suggestFollowUps).not.toHaveBeenCalled();
    // 已产出的部分回答保留。
    const [conv] = listConversations(kbId, userId);
    expect(conv.messages[1]).toMatchObject({ role: "assistant", content: "部分回答。" });
  });
});

describe("follow-up suggestions vs. the `done` frame", () => {
  // 每片 100 字，6 片 = 600 字回答；第 5 片后越过 500 字预览阈值。
  const PIECE = "这是一段用于测试追问生成时机的回答正文内容，长度固定为一百个字符。".padEnd(100, "文");

  it("long answer: starts follow-up generation mid-stream with the 500-char preview", async () => {
    let startedMidStream = false;
    mocks.generateStream.mockImplementation(async function* () {
      for (let i = 0; i < 6; i++) {
        yield { type: "token" as const, text: PIECE };
      }
      // 生成器还没结束（done 尚未发生）时追问生成必须已经启动
      startedMidStream = mocks.suggestFollowUps.mock.calls.length === 1;
      return { text: PIECE.repeat(6), citations: [] };
    });
    mocks.suggestFollowUps.mockResolvedValue(["追问A"]);
    const { req, trace } = await harness();

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    const body = await res.text();

    expect(startedMidStream).toBe(true);
    expect(mocks.suggestFollowUps).toHaveBeenCalledTimes(1);
    // 共享 mock 的签名是无参的，这里按真实调用形状读取参数
    const calls = mocks.suggestFollowUps.mock.calls as unknown as [string, string, unknown[]][];
    const [queryArg, answerArg] = calls[0];
    expect(queryArg).toBe("向量检索怎么实现？");
    // 传给追问生成的回答是完整回答的前缀，且不短于预览阈值
    expect(answerArg.length).toBeGreaterThanOrEqual(500);
    expect(PIECE.repeat(6).startsWith(answerArg)).toBe(true);
    // `done` 仍携带追问结果（契约不变）
    expect(body).toContain('"type":"done"');
    expect(body).toContain('"followUps":["追问A"]');
  });

  it("short answer: generates follow-ups after the stream with the whole answer", async () => {
    mocks.generateStream.mockImplementation(async function* () {
      yield { type: "token" as const, text: "简短回答。" };
      expect(mocks.suggestFollowUps).not.toHaveBeenCalled();
      return { text: "简短回答。", citations: [] };
    });
    mocks.suggestFollowUps.mockResolvedValue(["追问B"]);
    const { req, trace } = await harness();

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    const body = await res.text();

    expect(mocks.suggestFollowUps).toHaveBeenCalledTimes(1);
    expect((mocks.suggestFollowUps.mock.calls as unknown as [string, string, unknown[]][])[0][1]).toBe("简短回答。");
    expect(body).toContain('"followUps":["追问B"]');
  });
});
