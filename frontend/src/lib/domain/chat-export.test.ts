import { describe, expect, it } from "vitest";
import { buildConversationMarkdown } from "./chat-export";
import type { ChatMsg } from "./chat-types";

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${Object.values(vars).join(",")}` : key;

describe("buildConversationMarkdown", () => {
  it("renders user/assistant turns, citation links and follow-ups", () => {
    const messages: ChatMsg[] = [
      { id: "u1", role: "user", content: "什么是 RAG？" },
      {
        id: "a1",
        role: "assistant",
        content: "RAG 是检索增强生成[1]。",
        citations: [
          { n: 1, docName: "doc.md", chunkIndex: 2, snippet: "line1\nline2", score: 0.9 },
        ] as ChatMsg["citations"],
        followUps: ["如何调参？"],
      },
    ];
    const md = buildConversationMarkdown(messages, "conv_1234", { t, language: "en" });
    expect(md).toContain("page.chat.conversationExport");
    expect(md).toContain("page.chat.conversationId:conv_1234");
    expect(md).toContain("page.chat.user");
    expect(md).toContain("什么是 RAG？");
    expect(md).toContain("RAG 是检索增强生成[[1]](#ref-1)。");
    expect(md).toContain("page.chat.sourcesHeading");
    expect(md).toContain("page.chat.voiceInput:1,doc.md,3,90");
    expect(md).toContain("  > line1 line2");
    expect(md).toContain("- 如何调参？");
  });

  it("handles a user-only conversation without citation sections", () => {
    const md = buildConversationMarkdown([{ id: "u1", role: "user", content: "hi" }], "c", { t });
    expect(md).toContain("hi");
    expect(md).not.toContain("page.chat.sourcesHeading");
  });
});
