// Unit tests: rag/conversation-context (intent + history + follow-ups).
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  classifyIntent,
  buildHistoryMessages,
  buildContextualSystemPrompt,
  suggestFollowUps,
} from "./conversation-context";

const env = process.env;

afterEach(() => {
  process.env = { ...env };
  vi.unstubAllEnvs();
});

describe("classifyIntent", () => {
  it("detects chitchat greetings / thanks / goodbyes", () => {
    expect(classifyIntent("你好")).toBe("chitchat");
    expect(classifyIntent("Hello!")).toBe("chitchat");
    expect(classifyIntent("谢谢")).toBe("chitchat");
    expect(classifyIntent("再见")).toBe("chitchat");
    expect(classifyIntent("你是谁")).toBe("chitchat");
  });

  it("detects meta questions about the KB", () => {
    expect(classifyIntent("知识库里有哪些文档")).toBe("meta");
    expect(classifyIntent("list documents in the kb")).toBe("meta");
    expect(classifyIntent("知识库概况如何")).toBe("meta");
  });

  it("falls back to knowledge for real questions", () => {
    expect(classifyIntent("RAG 检索的 topK 怎么调")).toBe("knowledge");
    expect(classifyIntent("")).toBe("knowledge");
  });

  it("keeps >90% accuracy across the intent fixture set", () => {
    const intents: Array<[string, "chitchat" | "meta" | "knowledge"]> = [
      ["你好", "chitchat"], ["hello", "chitchat"], ["谢谢", "chitchat"], ["再见", "chitchat"],
      ["你是谁", "chitchat"], ["嗨", "chitchat"],
      ["这个库有哪些文档", "meta"], ["列出所有文件", "meta"], ["知识库有多少内容", "meta"],
      ["你支持什么功能", "meta"], ["能做什么", "meta"],
      ["什么是 RAG？", "knowledge"], ["如何实现向量检索", "knowledge"],
      ["BM25 算法的原理是什么", "knowledge"], ["对比 Redis 和 RabbitMQ", "knowledge"],
      ["解释一下余弦相似度", "knowledge"], ["这篇文档讲了什么内容", "knowledge"],
      ["总结一下这篇文章", "knowledge"],
    ];
    const correct = intents.filter(([q, expected]) => classifyIntent(q) === expected).length;
    expect(correct / intents.length).toBeGreaterThan(0.9);
    expect(classifyIntent("这个库有哪些文档")).toBe("meta");
    expect(classifyIntent("什么是RAG")).toBe("knowledge");
  });
});

describe("buildHistoryMessages", () => {
  it("caps history at the last 6 messages and truncates content", () => {
    const history = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: "m" + i + "x".repeat(600),
    }));
    const out = buildHistoryMessages(history);
    expect(out).toHaveLength(6);
    expect(out[0].content.length).toBeLessThanOrEqual(500);
  });

  it("returns [] for empty history", () => {
    expect(buildHistoryMessages([])).toEqual([]);
  });

  it("keeps the most recent messages in chronological order", () => {
    const history = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `Message ${i}`,
    }));
    const out = buildHistoryMessages(history);
    expect(out).toHaveLength(6);
    expect(out[5].content).toBe("Message 19");
  });
});

describe("buildContextualSystemPrompt", () => {
  it("includes base prompt, sources and the query", () => {
    const out = buildContextualSystemPrompt("什么是向量检索", [], "来源A\n来源B");
    expect(out[0].role).toBe("system");
    expect(out[0].content).toContain("【来源】");
    expect(out[0].content).toContain("来源A");
    expect(out[1]).toEqual({ role: "user", content: "什么是向量检索" });
  });

  it("adds chitchat instruction for chitchat intents", () => {
    const out = buildContextualSystemPrompt("你好", [], "");
    expect(out[0].content).toContain("闲聊问题");
  });

  it("adds history block when history exists", () => {
    const out = buildContextualSystemPrompt("q", [{ role: "user", content: "之前的问题" }], "");
    expect(out[0].content).toContain("【对话历史】");
  });

  it("includes all history messages and instructs pronoun resolution", () => {
    const history = [
      { role: "user" as const, content: "什么是 RAG？" },
      { role: "assistant" as const, content: "RAG 是检索增强生成，结合检索与生成。" },
      { role: "user" as const, content: "它有哪些优势？" },
      { role: "assistant" as const, content: "RAG 的优势包括准确性高、可溯源、减少幻觉。" },
      { role: "user" as const, content: "上面提到的准确性如何保证？" },
      { role: "assistant" as const, content: "通过引用来源和限制 LLM 仅基于检索内容回答。" },
    ];
    const out = buildContextualSystemPrompt("它还有什么劣势？", history, "来源内容");
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[0].content).toContain("对话历史");
    expect(out[0].content).toContain("RAG");
    expect(out[0].content).toContain("准确性");
    expect(out[0].content).toContain("它");
    expect(out[0].content).toContain("上面提到的");
  });
});

describe("suggestFollowUps (no LLM -> template)", () => {
  it("returns template suggestions keyed on query terms", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const out = await suggestFollowUps("什么是向量数据库", "答案内容", [{ docName: "报告.pdf" }]);
    expect(Array.isArray(out)).toBe(true);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(3);
    expect(out.some((s) => s.includes("向量数据库"))).toBe(true);
  });

  it("falls back to generic suggestions for short queries", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const out = await suggestFollowUps("hi", "答案", []);
    expect(out.length).toBeGreaterThan(0);
  });

  it("returns 3 bounded suggestions tied to the query and generic fallback", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const out = await suggestFollowUps("什么是 RAG？", "RAG 是检索增强生成技术。", [{ docName: "rag-intro.md" }]);
    expect(out).toHaveLength(3);
    for (const s of out) {
      expect(s.length).toBeGreaterThan(2);
      expect(s.length).toBeLessThanOrEqual(50);
    }
    expect(out.some((s) => s.includes("RAG") || s.includes("rag") || s.includes("相关"))).toBe(true);

    const generic = await suggestFollowUps("test", "answer", []);
    expect(generic).toHaveLength(3);
  });
});
