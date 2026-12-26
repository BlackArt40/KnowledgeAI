import { describe, expect, it } from "vitest";
import { classifyModelError, dedupeModelIds, normalizeBaseUrl, parseErrorShape } from "./model-form";

describe("normalizeBaseUrl", () => {
  it("keeps official preset /v1 unchanged without duplicate version", () => {
    const r = normalizeBaseUrl("https://api.openai.com/v1");
    expect(r.baseUrl).toBe("https://api.openai.com/v1");
    expect(r.chatUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect(r.notes).toEqual([]);
  });

  it("does not double /v1 for compatible-mode/v1 trailing slash (Cherry PR #351 regression)", () => {
    const r = normalizeBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1/");
    expect(r.baseUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1");
    expect(r.notes).not.toContain("addedV1");
    expect(r.chatUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
  });

  it("appends /v1 when missing and strips full endpoint suffixes", () => {
    expect(normalizeBaseUrl("https://api.example.com")).toMatchObject({
      baseUrl: "https://api.example.com/v1",
      notes: ["addedV1"],
    });
    const r = normalizeBaseUrl("https://api.example.com/v1/chat/completions");
    expect(r.baseUrl).toBe("https://api.example.com/v1");
    expect(r.notes).toContain("strippedSuffix");
    expect(normalizeBaseUrl("https://api.example.com/embeddings/").baseUrl).toBe("https://api.example.com/v1");
  });

  it("supports trailing # literal escape (no /v1 auto-append)", () => {
    const r = normalizeBaseUrl("https://gateway.example.com/custom/path/#");
    expect(r.baseUrl).toBe("https://gateway.example.com/custom/path");
    expect(r.notes).toContain("literalHash");
    expect(r.notes).not.toContain("addedV1");
    expect(r.chatUrl).toBe("https://gateway.example.com/custom/path/chat/completions");
  });

  it("trims whitespace and surrounding quotes, flags invalid urls without throwing", () => {
    expect(normalizeBaseUrl('  "https://api.deepseek.com/v1" \n').baseUrl).toBe("https://api.deepseek.com/v1");
    const bad = normalizeBaseUrl("ftp://bad");
    expect(bad.notes).toContain("invalidUrl");
    expect(normalizeBaseUrl("not a url").notes).toContain("invalidUrl");
    expect(normalizeBaseUrl("   ").baseUrl).toBe("");
  });

  it("preserves Azure deployment paths without appending /v1", () => {
    const r = normalizeBaseUrl("https://my-az.openai.azure.com/openai/deployments/gpt4o");
    expect(r.notes).not.toContain("addedV1");
  });
});

describe("error classification & helpers", () => {
  it("classifies HTTP status codes from upstream messages", () => {
    expect(classifyModelError("HTTP 401")).toBe("http401");
    expect(classifyModelError("HTTP 403")).toBe("http403");
    expect(classifyModelError("HTTP 404")).toBe("http404");
    expect(classifyModelError("HTTP 429")).toBe("http429");
    expect(classifyModelError("HTTP 500")).toBe("http5xx");
    expect(classifyModelError("HTTP 400")).toBe("http400");
  });

  it("distinguishes network timeout from base URL security rejection", () => {
    expect(classifyModelError("connection failed generic", 502)).toBe("network");
    expect(classifyModelError("AbortError timeout", 502)).toBe("network");
    expect(classifyModelError("policy msg with LLM_ALLOW_PRIVATE_BASE_URL=true", 400)).toBe("baseUrlBlocked");
    expect(classifyModelError("url format rejected", 400)).toBe("baseUrlBlocked");
    expect(classifyModelError("something else", 400)).toBe("baseUrlBlocked");
  });

  it("extracts structural ApiError fields safely and dedupes model ids case-sensitively", () => {
    const s = parseErrorShape({ message: "HTTP 401", status: 502 });
    expect(s).toEqual({ message: "HTTP 401", status: 502 });
    expect(parseErrorShape("plain error")).toEqual({ message: "plain error", status: null });
    expect(dedupeModelIds([" gpt-4o ", "", "gpt-4o", "GPT-4o"])).toEqual(["gpt-4o", "GPT-4o"]);
  });
});
