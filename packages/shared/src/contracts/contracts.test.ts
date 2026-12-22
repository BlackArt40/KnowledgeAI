// 请求体契约的行为测试：400 语义（error + code + issues）、字段级消息、以及
// trim/小写/数字强制等归一化是否与路由既有行为一致。
import { describe, it, expect } from "vitest";
import { z } from "zod";
import { INVALID_BODY_CODE, validateJsonBody } from "./http";
import { LoginRequest, RegisterRequest, PrivacySettingsRequest } from "./auth";
import { CreateKbRequest, UpdateKbRequest, KbShareRequest, SaveDocContentRequest } from "./kb";
import { CreateWebhookRequest } from "./webhooks";
import { CreateWorkspaceRequest, KbAccessRequest } from "./team";
import { CheckoutRequest } from "./billing";
import { CreateModelRequest, SystemConfigRequest } from "./admin";

describe("validateJsonBody", () => {
  it("returns parsed data on success", () => {
    const r = validateJsonBody(CreateKbRequest, { name: "产品文档" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.name).toBe("产品文档");
  });

  it("surfaces the first issue as `error` and keeps the full issue list", () => {
    const r = validateJsonBody(LoginRequest, {});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe("邮箱和密码必填");
      expect(r.issues.map((i) => i.path)).toEqual(["email", "password"]);
      expect(r.issues.every((i) => i.message.length > 0)).toBe(true);
    }
  });

  it("uses dotted paths for nested fields", () => {
    const r = validateJsonBody(CreateWebhookRequest, { url: "https://x", events: ["nope"] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0].path).toBe("events.0");
  });

  it("keeps Chinese field messages instead of zod's English defaults", () => {
    const cases: [z.ZodType, unknown, string][] = [
      [CreateKbRequest, { desc: "x" }, "知识库名称不能为空"],
      [CreateWorkspaceRequest, {}, "工作区名称不能为空"],
      [CheckoutRequest, { plan: "free", method: "card" }, "plan 非法（仅支持 pro / enterprise）"],
      [CheckoutRequest, { plan: "pro", method: "cash" }, "method 非法"],
      [CreateModelRequest, { provider: "nope" }, "provider 非法"],
      [KbAccessRequest, {}, "kbId 必填"],
      [KbAccessRequest, { kbId: "kb1", access: "own" }, "access 必须是 view / edit / private"],
    ];
    for (const [schema, input, message] of cases) {
      const r = validateJsonBody(schema, input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe(message);
    }
  });
});

describe("字段归一化", () => {
  it("trims and lowercases emails", () => {
    const r = validateJsonBody(RegisterRequest, {
      name: " 小明 ",
      email: " A@B.COM ",
      password: "12345678",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.name).toBe("小明");
      expect(r.data.email).toBe("a@b.com");
    }
  });

  it("rejects short passwords before the route sees them", () => {
    const r = validateJsonBody(RegisterRequest, { name: "a", email: "a@b.co", password: "1234567" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("密码至少 8 位");
  });

  it("rejects whitespace-only free text but never rewrites it", () => {
    const bad = validateJsonBody(SaveDocContentRequest, { content: "   \n " });
    expect(bad.ok).toBe(false);
    const good = validateJsonBody(SaveDocContentRequest, { content: "  保留缩进 " });
    expect(good.ok).toBe(true);
    // trim 只用于校验，落库内容保持原样
    if (good.ok) expect(good.data.content).toBe("  保留缩进 ");
  });

  it("accepts a numeric maxViews and rejects strings / non-positive integers", () => {
    const ok = validateJsonBody(KbShareRequest, { maxViews: 3 });
    expect(ok.ok && ok.data.maxViews).toBe(3);
    const cleared = validateJsonBody(KbShareRequest, { maxViews: null });
    expect(cleared.ok && cleared.data.maxViews).toBeNull();
    for (const bad of ["3", "abc", 0, -1, 1.5]) {
      const r = validateJsonBody(KbShareRequest, { maxViews: bad });
      expect(r.ok, `maxViews=${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it("bounds the share password at 128 chars", () => {
    const ok = validateJsonBody(KbShareRequest, { password: "x".repeat(128) });
    expect(ok.ok).toBe(true);
    const tooLong = validateJsonBody(KbShareRequest, { password: "x".repeat(129) });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toBe("密码最长 128 个字符");
  });

  it("strips unknown keys for plain shapes and rejects them on strict patches", () => {
    const strict = validateJsonBody(PrivacySettingsRequest, { analytics: true, bogus: 1 });
    expect(strict.ok).toBe(true);
    if (strict.ok) expect("bogus" in strict.data).toBe(false);

    const ok = validateJsonBody(UpdateKbRequest, {
      baseVersion: 2,
      name: "新名称",
      desc: "新描述",
      chunkSize: 800,
      topK: 8,
      graphRag: false,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.data.topK).toBe(8);

    const bad = validateJsonBody(UpdateKbRequest, { baseVersion: 2, ragTopK: 8 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toBe("包含不支持的字段");
      expect(bad.issues[0]?.path).toBe("");
      expect(bad.issues[0]?.message).toBe("包含不支持的字段");
    }
  });

  it("parses system config updates into a Partial<SystemConfig>", () => {
    const r = validateJsonBody(SystemConfigRequest, { allowSignup: false, providers: [] });
    expect(r.ok).toBe(true);
    // provider 派生字段被剔除：PATCH 无法覆盖它们
    if (r.ok) expect(r.data).toEqual({ allowSignup: false });
  });
});

describe("错误码", () => {
  it("exposes a single stable machine code for body validation failures", () => {
    expect(INVALID_BODY_CODE).toBe("invalid_body");
  });
});
