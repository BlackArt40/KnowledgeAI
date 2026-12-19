// C3 属性测试（2026-12-11 不变量审计）：共享会话的写权限真值表。
//
// 不变量：对任意 (调用者, 会话, shared, regenerate) 组合，
//   rejected ⇔ 调用者 ≠ 会话 owner ∧ (¬shared ∨ regenerate)
// 即：非共享会话外人一律 403（P0-3 原有契约）；共享会话外人可协作追加消息
// （P4-1 设计行为）但绝不能触发 regenerate 删除他人的回答（C3 修复点）。
// 反例历史：非 owner 经 sharedOk 放行后可 popLastAssistantMessage 删除 owner 回答。
import { beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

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
import { createConversation, addMessage, getConversation, setConversationShared } from "./store";
import { createKb } from "@/lib/kb/store";
import { findUserByEmail, seed as seedUsers } from "@/lib/auth/store";
import { createToken } from "@/lib/auth/session";
import type { ApiTraceHandle } from "@/lib/obs/trace";

const STORE_KEYS = [
  "__KAI_CHAT_STORE__", "__KAI_KB_STORE__", "__KAI_USER_STORE__", "__KAI_TEAM_STORE__",
  "__KAI_WORKSPACE_STORE__", "__KAI_RATE_RECENT__", "__KAI_RATE_STATS__",
  "__KAI_NOTIF_STORE__", "__KAI_AUDIT_STORE__",
] as const;

// 4 个种子用户：全员同 workspace，非私有 KB 默认可 view
const SEED_EMAILS = ["owner@knowledgeai.dev", "admin@knowledgeai.dev", "editor@knowledgeai.dev", "viewer@knowledgeai.dev"] as const;
const OWNER_EMAIL = SEED_EMAILS[0];

interface Ctx {
  kbId: string;
  convId: string;
  assistantId: string;
  tokens: Map<string, string>;
}

async function setup(): Promise<Ctx> {
  const kb = createKb({ name: "属性测试KB", desc: "" }, "usr_owner");
  const conv = createConversation(kb.id, "共享会话", "usr_owner", "ws_default");
  addMessage(conv.id, { role: "user", content: "原问题" });
  const assistant = addMessage(conv.id, { role: "assistant", content: "原回答" })!;
  const tokens = new Map<string, string>();
  for (const email of SEED_EMAILS) {
    const u = findUserByEmail(email);
    if (!u) throw new Error("seed user missing");
    tokens.set(email, await createToken({ id: u.id, email: u.email, name: u.name, role: u.role }, 60));
  }
  return { kbId: kb.id, convId: conv.id, assistantId: assistant.id, tokens };
}

async function callAs(ctx: Ctx, email: string, opts: { regenerate: boolean }): Promise<Response> {
  const req = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `kai-token=${ctx.tokens.get(email)}` },
    body: JSON.stringify({ kbId: ctx.kbId, conversationId: ctx.convId, query: "问", regenerate: opts.regenerate }),
  });
  const trace: ApiTraceHandle = { traceId: "trace_prop", end: vi.fn() };
  return handleChatRequest(req, trace, { endpoint: "/api/chat" });
}

describe("regenerate permission truth table（C3）", () => {
  beforeEach(() => {
    for (const key of STORE_KEYS) delete (globalThis as Record<string, unknown>)[key];
    seedUsers();
    vi.clearAllMocks();
    mocks.generateStream.mockImplementation(async function* () {
      yield { type: "token" as const, text: "新回答。" };
      return { text: "新回答。", citations: [] };
    });
    mocks.retrieve.mockResolvedValue([]);
  });

  it("对任意 (调用者, shared, regenerate) 组合：rejected ⇔ 非 owner ∧ (¬shared ∨ regenerate)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...SEED_EMAILS),
        fc.boolean(),
        fc.boolean(),
        async (caller, shared, regenerate) => {
          for (const key of STORE_KEYS) delete (globalThis as Record<string, unknown>)[key];
          seedUsers();
          const ctx = await setup();
          setConversationShared(ctx.convId, shared);

          const res = await callAs(ctx, caller, { regenerate });
          const rejected = caller !== OWNER_EMAIL && (!shared || regenerate);
          expect(res.status).toBe(rejected ? 403 : 200);

          if (rejected) {
            // C3 的核心后果断言：他人的回答必须原封不动（内存未 pop）
            const after = getConversation(ctx.convId)!;
            expect(after.messages.some((m) => m.id === ctx.assistantId)).toBe(true);
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it("被拒绝时 DB 也必须保持干净：persistConversation 不因 403 路径触发删除", async () => {
    // 聚焦 C3 唯一新增分支：shared + 非 owner + regenerate（此前恰好绕过全部校验）
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...SEED_EMAILS.slice(1)),
        async (caller) => {
          for (const key of STORE_KEYS) delete (globalThis as Record<string, unknown>)[key];
          seedUsers();
          const ctx = await setup();
          setConversationShared(ctx.convId, true);

          const res = await callAs(ctx, caller, { regenerate: true });
          expect(res.status).toBe(403);
          const body = await res.json();
          expect(body).toMatchObject({ error: "无权重新生成共享会话的回答", code: "forbidden" });

          const after = getConversation(ctx.convId)!;
          expect(after.messages.map((m) => m.id)).toEqual([
            getConversation(ctx.convId)!.messages[0].id,
            ctx.assistantId,
          ]);
          expect(after.messages[1]).toMatchObject({ role: "assistant", content: "原回答" });
        }
      ),
      { numRuns: 20 }
    );
  });
});
