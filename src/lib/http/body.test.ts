// parseBody：把 HTTP 层失败（JSON 解析 / 契约校验）统一成 400 + 统一响应体。
import { describe, it, expect } from "vitest";
import { z } from "zod";
import { parseBody, badRequest } from "./body";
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
