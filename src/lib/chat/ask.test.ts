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
  deleteMessageFromDb: vi.fn(async () => true),
}));

vi.mock("@/lib/rag/generator", () => ({ generateStream: mocks.generateStream }));
vi.mock("@/lib/rag/retriever", () => ({ retrieve: mocks.retrieve }));
vi.mock("@/lib/rag/conversation-context", () => ({ suggestFollowUps: mocks.suggestFollowUps }));
vi.mock("@/lib/usage/store", () => ({ recordQa: mocks.recordQa }));
vi.mock("@/lib/observability/errors", () => ({ reportError: mocks.reportError }));
vi.mock("@/lib/db/persist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/persist")>();
  return { ...actual, deleteMessageFromDb: mocks.deleteMessageFromDb };
});

import { handleChatRequest } from "./ask";
import { askOnce } from "./ask-once";
import { listConversations, createConversation, addMessage, setConversationShared, getConversation } from "./store";
import { createKb, addDocument, setDocumentAccess } from "@/lib/kb/store";
import { findUserByEmail, seed as seedUsers } from "@/lib/auth/store";
import { createToken } from "@/lib/auth/session";
import type { ApiTraceHandle } from "@/lib/observability/trace";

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
  mocks.deleteMessageFromDb.mockReset();
  mocks.deleteMessageFromDb.mockResolvedValue(true);
});

interface Harness {
  kbId: string;
  userId: string;
  req: Request;
  trace: ApiTraceHandle;
}

async function harness(): Promise<Harness> {
  const kb = createKb({ name: "空回答测试", desc: "" }, "usr_owner");
  const user = findUserByEmail("owner@knowledgeai.dev");
  if (!user) throw new Error("seed user missing");
  const token = await createToken({ id: user.id, email: user.email, name: user.name, role: user.role }, 60);
  const req = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `kai-token=${token}` },
    body: JSON.stringify({ kbId: kb.id, query: "向量检索怎么实现？" }),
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

describe("shared conversation permission boundary", () => {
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

describe("retrieval honours document visibility", () => {
  it("drops private-doc and missing-doc chunks for non-owners, keeps visible ones", async () => {
    const kb = createKb({ name: "文档权限测试", desc: "" }, "usr_owner");
    const pub = addDocument({
      kbId: kb.id,
      name: "公开.txt",
      size: 10,
      content: "公开内容",
      skipEnqueue: true,
    });
    const priv = addDocument({
      kbId: kb.id,
      name: "私密.txt",
      size: 10,
      content: "私密内容",
      skipEnqueue: true,
    });
    setDocumentAccess(priv.id, "private");

    mocks.retrieve.mockResolvedValue([
      { docId: pub.id, docName: pub.name, chunkIndex: 0, text: "公开内容", score: 0.9 },
      { docId: priv.id, docName: priv.name, chunkIndex: 0, text: "私密内容", score: 0.8 },
      // 残留向量：文档已删除 / 内存中不存在 → 必须 fail-closed 丢弃
      { docId: "doc_missing", docName: "已删除.txt", chunkIndex: 0, text: "残留内容", score: 0.7 },
    ]);
    mocks.generateStream.mockImplementation(async function* () {
      yield { type: "token" as const, text: "公开回答。" };
      return { text: "公开回答。", citations: [] };
    });

    // editor 与 owner 同 workspace、默认 view 权限：能看公开文档，不能看 private 文档。
    const editor = findUserByEmail("editor@knowledgeai.dev");
    if (!editor) throw new Error("seed user missing");
    const token = await createToken(
      { id: editor.id, email: editor.email, name: editor.name, role: editor.role },
      60
    );
    const req = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `kai-token=${token}` },
      body: JSON.stringify({ kbId: kb.id, query: "哪些文档可以引用？" }),
    });
    const trace: ApiTraceHandle = { traceId: "trace_p0_2", end: vi.fn() };

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    expect(res.status).toBe(200);
    const body = await res.text();

    // generateStream(query, chunks, ...) 收到的可见 chunk 只剩公开文档
    const genArgs = (
      mocks.generateStream.mock.calls as unknown as [string, Array<{ docId: string }>][]
    )[0];
    expect(genArgs[1].map((c) => c.docId)).toEqual([pub.id]);
    expect(body).toContain('"type":"done"');
    expect(body).not.toContain("私密.txt");
    expect(body).not.toContain("已删除.txt");
  });
});

describe("regenerate persistence guard", () => {
  it("returns 503 and keeps the old answer when DB delete fails", async () => {
    const kb = createKb({ name: "重答持久化失败测试", desc: "" }, "usr_owner");
    const conv = createConversation(kb.id, "conv", "usr_owner", "ws_default");
    addMessage(conv.id, { role: "user", content: "问题" });
    const old = addMessage(conv.id, { role: "assistant", content: "旧回答" })!;
    mocks.deleteMessageFromDb.mockResolvedValueOnce(false);

    const owner = findUserByEmail("owner@knowledgeai.dev");
    if (!owner) throw new Error("seed user missing");
    const token = await createToken(
      { id: owner.id, email: owner.email, name: owner.name, role: owner.role },
      60
    );
    const req = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `kai-token=${token}` },
      body: JSON.stringify({ kbId: kb.id, conversationId: conv.id, query: "重答一次", regenerate: true }),
    });
    const trace: ApiTraceHandle = { traceId: "trace_p1_2", end: vi.fn() };

    const res = await handleChatRequest(req, trace, { endpoint: "/api/chat" });
    expect(res.status).toBe(503);
    expect(mocks.deleteMessageFromDb).toHaveBeenCalledWith(old.id);
    expect(mocks.generateStream).not.toHaveBeenCalled();
    // 旧回答未被 pop（内存与 DB 保持一致，用户可重试）
    const after = getConversation(conv.id);
    expect(after?.messages.map((m) => m.id)).toEqual([conv.messages[0].id, old.id]);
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

describe("askOnce - direct in-process pipeline", () => {
  async function ownerUser() {
    const row = findUserByEmail("owner@knowledgeai.dev");
    if (!row) throw new Error("seed user missing");
    return { id: row.id, email: row.email, name: row.name, role: row.role, platformRole: row.role, workspaceId: "ws_default" };
  }

  it("collects streamed tokens without constructing an HTTP Request/Response", async () => {
    mocks.generateStream.mockImplementation(async function* () {
      yield { type: "token" as const, text: "直接回答。" };
      return { text: "直接回答。", citations: [] };
    });
    const { kbId } = await harness();
    const result = await askOnce(await ownerUser(), kbId, "问题");
    expect(result.error).toBeNull();
    expect(result.answer).toBe("直接回答。");
    expect(mocks.recordQa).toHaveBeenCalledTimes(1);
  });

  it("maps pre-stream rejections to an error message without an HTTP route", async () => {
    const result = await askOnce(await ownerUser(), "kb_missing", "问题");
    expect(result.answer).toBe("");
    expect(result.error).toBe("知识库不存在");
    expect(mocks.generateStream).not.toHaveBeenCalled();
  });
});
