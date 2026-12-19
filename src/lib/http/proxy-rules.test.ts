// P0-1 回归：免限流规则必须是"精确路径 / 边界安全前缀 + 方法过滤"，
// 不能像旧实现那样让整个子树（含写接口）绕过 proxy 限流；健康探针独立短路。
import { describe, expect, it } from "vitest";
import { isHealthProbePath, isRateLimitExempt, resolveTraceId } from "./proxy-rules";

describe("isRateLimitExempt", () => {
  it("exempts the chat SSE endpoint only for POST (subtree stays limited)", () => {
    expect(isRateLimitExempt("/api/chat", "POST")).toBe(true);
    expect(isRateLimitExempt("/api/chat", "GET")).toBe(false);
    expect(isRateLimitExempt("/api/chat/conversations", "GET")).toBe(false);
    expect(isRateLimitExempt("/api/chat/conversations", "POST")).toBe(false);
    expect(isRateLimitExempt("/api/chat/feedback", "POST")).toBe(false);
  });

  it("exempts notifications GET polling but still limits writes", () => {
    expect(isRateLimitExempt("/api/notifications", "GET")).toBe(true);
    expect(isRateLimitExempt("/api/notifications", "POST")).toBe(false);
    expect(isRateLimitExempt("/api/notifications/preferences", "PATCH")).toBe(false);
    expect(isRateLimitExempt("/api/notifications/n1/read", "POST")).toBe(false);
    // SSE stream suffix rule still applies
    expect(isRateLimitExempt("/api/notifications/events", "GET")).toBe(true);
  });

  it("exempts only the bot callback path, not bot CRUD", () => {
    expect(isRateLimitExempt("/api/integrations/bot", "GET")).toBe(false);
    expect(isRateLimitExempt("/api/integrations/bot", "POST")).toBe(false);
    expect(isRateLimitExempt("/api/integrations/bot/b1", "DELETE")).toBe(false);
    expect(isRateLimitExempt("/api/integrations/bot/m/tok_123", "POST")).toBe(true);
    expect(isRateLimitExempt("/api/integrations/bot/m/tok_123", "GET")).toBe(false);
  });

  it("keeps exact-path endpoints exact (no accidental sibling matches)", () => {
    expect(isRateLimitExempt("/api/auth/me", "GET")).toBe(true);
    expect(isRateLimitExempt("/api/auth/me", "POST")).toBe(false);
    expect(isRateLimitExempt("/api/auth/me/extra", "GET")).toBe(false);
    expect(isRateLimitExempt("/api/agent/run", "POST")).toBe(true);
    expect(isRateLimitExempt("/api/agent/run", "GET")).toBe(false);
    expect(isRateLimitExempt("/api/agent/tasks", "POST")).toBe(false);
    expect(isRateLimitExempt("/api/billing/webhook", "POST")).toBe(true);
    expect(isRateLimitExempt("/api/openapi.json", "GET")).toBe(true);
    expect(isRateLimitExempt("/api/chatx", "POST")).toBe(false);
  });

  it("keeps share token routes and /events streams exempt", () => {
    expect(isRateLimitExempt("/api/share/doc/tok", "GET")).toBe(true);
    expect(isRateLimitExempt("/api/share/kb/tok", "POST")).toBe(true);
    expect(isRateLimitExempt("/api/team/presence/events", "GET")).toBe(true);
    expect(isRateLimitExempt("/api/knowledge-base/kb1/events", "GET")).toBe(true);
  });

  it("limits ordinary routes regardless of method", () => {
    expect(isRateLimitExempt("/api/knowledge-base", "GET")).toBe(false);
    expect(isRateLimitExempt("/api/team/members/m1", "PATCH")).toBe(false);
    expect(isRateLimitExempt("/api/admin/users/u1", "DELETE")).toBe(false);
  });
});

describe("isHealthProbePath", () => {
  it("matches only the three probe endpoints", () => {
    expect(isHealthProbePath("/api/health")).toBe(true);
    expect(isHealthProbePath("/api/health/ready")).toBe(true);
    expect(isHealthProbePath("/api/health/db")).toBe(true);
    expect(isHealthProbePath("/api/healthz")).toBe(false);
    expect(isHealthProbePath("/api/health/ready/extra")).toBe(false);
  });
});

describe("resolveTraceId", () => {
  const gen = () => "generated-trace";

  it("reuses a well-formed incoming trace id", () => {
    expect(resolveTraceId("trace-abc12345", gen)).toBe("trace-abc12345");
    expect(resolveTraceId("a".repeat(8), gen)).toBe("a".repeat(8));
    expect(resolveTraceId("a".repeat(64), gen)).toBe("a".repeat(64));
  });

  it("regenerates when missing or malformed (log injection guard)", () => {
    expect(resolveTraceId(null, gen)).toBe("generated-trace");
    expect(resolveTraceId("", gen)).toBe("generated-trace");
    expect(resolveTraceId("short", gen)).toBe("generated-trace");
    expect(resolveTraceId("a".repeat(65), gen)).toBe("generated-trace");
    expect(resolveTraceId("trace id with spaces", gen)).toBe("generated-trace");
    expect(resolveTraceId("trace\n{\"level\":30}", gen)).toBe("generated-trace");
    expect(resolveTraceId("trace<script>", gen)).toBe("generated-trace");
  });
});
