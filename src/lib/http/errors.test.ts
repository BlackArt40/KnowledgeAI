// 契约：错误响应统一带 code + 保留中文 error 兜底 + 透传 extra 字段。
import { describe, expect, it } from "vitest";
import {
  apiBadRequest,
  apiError,
  apiForbidden,
  apiInternalError,
  apiNotFound,
  apiServiceUnavailable,
  apiUnauthorized,
} from "./errors";

describe("apiError helpers", () => {
  it("builds the { error, code, ...extra } envelope with the requested status", async () => {
    const res = apiError(409, "conflict", "该知识库设置已被其他成员修改", {
      currentVersion: 3,
    });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      error: "该知识库设置已被其他成员修改",
      code: "conflict",
      currentVersion: 3,
    });
  });

  it("shortcuts keep the default Chinese fallback message and matching code", async () => {
    const check = async (
      res: ReturnType<typeof apiUnauthorized>,
      status: number,
      code: string,
      error: string
    ) => {
      expect(res.status).toBe(status);
      await expect(res.json()).resolves.toMatchObject({ code, error });
    };
    await check(apiUnauthorized(), 401, "unauthorized", "未登录");
    await check(apiForbidden("无编辑权限"), 403, "forbidden", "无编辑权限");
    await check(apiBadRequest(), 400, "bad_request", "请求无效");
    await check(apiNotFound("知识库不存在"), 404, "not_found", "知识库不存在");
    await check(
      apiServiceUnavailable(),
      503,
      "service_unavailable",
      "服务暂时不可用，请稍后重试"
    );
    await check(apiInternalError(), 500, "internal_error", "服务器内部错误，请稍后重试");
  });

  it("rejects unregistered error codes at compile time", () => {
    // @ts-expect-error 未登记在 API_ERROR_I18N_KEYS 的错误码不允许传入 apiError
    void apiError(400, "unregistered_test_code", "测试未登记错误码");
    const arbitrary: string = "conflict";
    // @ts-expect-error 即使是 string 变量也不能绕过错误码联合类型
    void apiError(409, arbitrary, "动态字符串不应绕过目录");
  });
});
