// parseBody：把 HTTP 层失败（JSON 解析 / 契约校验 / 体积超限）统一成 400 / 413。
import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  parseBody,
  badRequest,
  payloadTooLarge,
  readFormData,
  readJsonBody,
  MAX_JSON_BODY_BYTES,
} from "./body";
import { CreateKbRequest } from "@kai/shared/contracts/kb";

const schema = CreateKbRequest;

function jsonRequest(body: string, contentType = "application/json") {
  return new Request("http://localhost/api/x", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
}

describe("parseBody", () => {
  it("returns parsed data for a valid body", async () => {
    const r = await parseBody(jsonRequest(JSON.stringify({ name: " 产品 " })), schema);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.name).toBe("产品");
  });

  it("maps unparseable JSON to 400 无效的请求体", async () => {
    const r = await parseBody(jsonRequest("{not json"), schema);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.response.status).toBe(400);
      await expect(r.response.json()).resolves.toEqual({
        error: "无效的请求体",
        code: "invalid_body",
      });
    }
  });

  it("maps schema failures to 400 with field-level issues", async () => {
    const r = await parseBody(jsonRequest(JSON.stringify({ desc: "x" })), schema);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.response.status).toBe(400);
      await expect(r.response.json()).resolves.toEqual({
        error: "知识库名称不能为空",
        code: "invalid_body",
        issues: [{ path: "name", message: "知识库名称不能为空" }],
      });
    }
  });

  it("treats a missing body as {} when lenient", async () => {
    const optional = z.object({ action: z.enum(["cancel", "resume"]).optional().default("cancel") });
    const r = await parseBody(jsonRequest(""), optional, { lenient: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.action).toBe("cancel");
  });

  it("still rejects a missing body when not lenient", async () => {
    const r = await parseBody(jsonRequest(""), schema);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(400);
  });
});

describe("badRequest", () => {
  it("omits the issues array when there is nothing field-level", async () => {
    const res = badRequest("参数不合法");
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "参数不合法", code: "invalid_body" });
  });
});

// 第 0 批止血：登录用户不能再靠超大 body 打爆内存。
describe("请求体体积上限", () => {
  function bigJsonRequest(bytes: number): Request {
    return new Request("http://localhost/api/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x".repeat(bytes) }),
    });
  }

  it("parseBody 对超过 1MB 的 JSON 返回 413 而不是缓冲后校验", async () => {
    const r = await parseBody(bigJsonRequest(MAX_JSON_BODY_BYTES + 1024), schema);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.response.status).toBe(413);
      await expect(r.response.json()).resolves.toEqual({
        error: "请求体过大",
        code: "payload_too_large",
      });
    }
  });

  it("体积超限在 lenient 模式下也不放过（lenient 只宽容解析失败）", async () => {
    const lenient = z.object({ name: z.string().optional() });
    const r = await parseBody(bigJsonRequest(MAX_JSON_BODY_BYTES + 1024), lenient, { lenient: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(413);
  });

  it("readJsonBody 用显式 maxBytes 封顶并区分 too_large / invalid", async () => {
    const tooLarge = await readJsonBody(bigJsonRequest(64), 32);
    expect(tooLarge).toMatchObject({ ok: false, reason: "too_large" });

    const invalid = await readJsonBody(jsonRequest("{not json"), 1024);
    expect(invalid).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("readFormData 在额度内正常解析，超限返回 413", async () => {
    function formRequest(payload: string): Request {
      const form = new FormData();
      form.append("files", new Blob([payload], { type: "text/markdown" }), "a.md");
      return new Request("http://localhost/api/x", { method: "POST", body: form });
    }

    const ok = await readFormData(formRequest("hello"), 1024 * 1024);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const file = ok.form.get("files") as File;
      expect(file.size).toBe(5);
    }

    const denied = await readFormData(formRequest("x".repeat(4096)), 1024);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.response.status).toBe(413);
      await expect(denied.response.json()).resolves.toMatchObject({ code: "payload_too_large" });
    }
  });

  it("payloadTooLarge 使用 413 + payload_too_large", async () => {
    const res = payloadTooLarge();
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({ error: "请求体过大", code: "payload_too_large" });
  });
});
