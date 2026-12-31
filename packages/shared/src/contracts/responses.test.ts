// Zod response schemas for core domains (kb/chat/agent). Parsing proves
// runtime validation, and the annotated assignments prove the inferred DTOs
// stay structurally compatible with the shared domain types.
import { describe, expect, it } from "vitest";
import type { AgentTask } from "../agent/types";
import {
  KbListResponseSchema,
  KbDetailResponseSchema,
  ShareLinkResponseSchema,
  KbGraphResponseSchema,
  ConversationsResponseSchema,
  ConversationDetailResponseSchema,
  AgentTasksResponseSchema,
  AgentTaskResponseEnvelopeSchema,
  AgentShareResponseSchema,
  AgentCommentsResponseSchema,
  type KbListItem,
  type KbDetail,
  type ConvLite,
  type ConvMessage,
  type AgentTaskResponse,
} from "./responses";

describe("kb response schemas", () => {
  it("parses list / detail / share / graph payloads and infers DTO types", () => {
    const kb = {
      id: "kb_1", name: "产品文档", desc: "", color: "", initial: "产",
      ownerId: "usr_owner", workspaceId: "ws_default", createdAt: 1, updatedAt: 2,
      settings: { chunkSize: 500, chunkOverlap: 50, embeddingModel: "m", topK: 5 },
      version: 1,
    };
    const list = KbListResponseSchema.parse({
      kbs: [{ ...kb, shared: false, ownerName: "张明", stats: { total: 1, ready: 1, processing: 0, chunks: 2 } }],
    });
    const items: KbListItem[] = list.kbs ?? [];
    expect(items[0].stats.chunks).toBe(2);

    const detail: KbDetail = KbDetailResponseSchema.parse({
      kb,
      docs: [
        { id: "doc_1", kbId: "kb_1", name: "a.md", type: "markdown", status: "ready", progress: 100, chunks: 2, size: 10, uploadedAt: 3, access: null },
      ],
      stats: { total: 1, ready: 1, processing: 0, chunks: 2, size: 10 },
      permissions: { canEdit: true },
    });
    expect(detail.docs[0].name).toBe("a.md");

    const share = ShareLinkResponseSchema.parse({
      share: { token: "ks_abc", expiresAt: undefined, maxViews: null, views: 2, kbId: "kb_1" },
    });
    expect(share.share).toEqual({ token: "ks_abc", expiresAt: null, maxViews: null, views: 2 });
    expect(ShareLinkResponseSchema.parse({ share: null }).share).toBeNull();

    const graph = KbGraphResponseSchema.parse({
      kb: { id: "kb_1", name: "产品文档" },
      nodes: [{ id: "n1", label: "A", type: "concept", mentions: 2, docCount: 1 }],
      edges: [{ id: "e1", source: "n1", target: "n1", type: "related", weight: 0.5 }],
    });
    expect(graph.edges[0].weight).toBe(0.5);
  });

  it("rejects malformed kb payloads (renamed / missing fields surface at runtime)", () => {
    expect(() => KbListResponseSchema.parse({ kbs: [{ id: 1 }] })).toThrow();
    expect(() => KbListResponseSchema.parse({})).toThrow();
  });
});

describe("chat response schemas", () => {
  it("parses conversation lists and message histories", () => {
    const list = ConversationsResponseSchema.parse({
      conversations: [
        { id: "conv_1", kbId: "kb_1", title: "t", updatedAt: 10, archived: false, tags: ["a"], messages: [{ id: "ignored" }] },
      ],
    });
    const convs: ConvLite[] = list.conversations ?? [];
    expect(convs[0]).toMatchObject({ id: "conv_1", tags: ["a"] });

    const detail = ConversationDetailResponseSchema.parse({
      conversation: {
        id: "conv_1",
        messages: [
          { id: "m1", role: "user", content: "hi", createdAt: 1 },
          {
            id: "m2", role: "assistant", content: "ok", createdAt: 2,
            citations: [{ n: 1, docId: "d1", docName: "a.md", chunkIndex: 0, snippet: "s", score: 0.9 }],
            feedback: "up",
          },
        ],
      },
    });
    const messages: ConvMessage[] = detail.conversation?.messages ?? [];
    expect(messages).toHaveLength(2);
    expect(messages[1].citations?.[0].docId).toBe("d1");
  });

  it("rejects unknown message roles", () => {
    expect(() =>
      ConversationDetailResponseSchema.parse({
        conversation: { id: "c", messages: [{ id: "m", role: "system", content: "x" }] },
      })
    ).toThrow();
  });
});

describe("agent response schemas", () => {
  const task = {
    id: "task_1", topic: "主题", workspaceId: "ws_default", outputFormat: "report" as const,
    agents: ["planner", "searcher", "analyzer", "writer"] as const,
    maxSteps: 5, status: "done" as const,
    steps: [{ role: "planner", name: "规划 Agent", status: "done", progress: 100, detail: "完成" }],
    citations: [{ n: 1, title: "来源", source: "公开检索", snippet: "摘要", score: 0.8 }],
    outline: ["背景"], createdAt: 1, updatedAt: 2,
  };

  it("parses task list / detail / share / comments and matches AgentTask", () => {
    const list = AgentTasksResponseSchema.parse({
      tasks: [{ ...task, versions: undefined, comments: undefined, versionCount: 0, commentCount: 0 }],
    });
    const tasks: AgentTaskResponse[] = list.tasks ?? [];
    expect(tasks).toHaveLength(1);

    const detail = AgentTaskResponseEnvelopeSchema.parse({ task });
    // Compile-time compatibility with the shared domain interface.
    const shared: AgentTask = detail.task!;
    expect(shared.id).toBe("task_1");

    const share = AgentShareResponseSchema.parse({
      shareConfig: { enabled: true, views: 3, hasPassword: true, expiresAt: 123 },
    });
    expect(share.shareConfig?.hasPassword).toBe(true);

    const comments = AgentCommentsResponseSchema.parse({
      comments: [{ id: "c1", userName: "张明", text: "hi", createdAt: 1 }],
    });
    expect(comments.comments?.[0].text).toBe("hi");
  });

  it("rejects malformed task status", () => {
    expect(() => AgentTaskResponseEnvelopeSchema.parse({ task: { ...task, status: "unknown" } })).toThrow();
  });
});
