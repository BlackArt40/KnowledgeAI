// P1-4：服务端错误本地化契约 —— 中文优先保留服务端具体原因，英文按 code/状态
// 映射且绝不回显中文服务端 message。
import { afterEach, describe, expect, it } from "vitest";
import { getI18nInstance } from "@kai/shared/i18n/translate";
import { localizeApiError } from "./error-text";

afterEach(async () => {
  await getI18nInstance().changeLanguage("zh-CN");
});

describe("localizeApiError", () => {
  it("zh-CN prefers the specific server message and falls back by code/status", () => {
    expect(
      localizeApiError({ status: 403, code: "forbidden", message: "仅拥有者可删除" })
    ).toBe("仅拥有者可删除");
    expect(localizeApiError({ status: 404 })).toBe("请求的资源不存在");
    expect(localizeApiError({ code: "needPassword" })).toBe("需要访问密码");
    expect(localizeApiError({ status: 503 })).toBe("服务暂时不可用，请稍后重试");
  });

  it("en maps codes first, then HTTP status, never echoing the Chinese message", async () => {
    await getI18nInstance().changeLanguage("en");
    expect(
      localizeApiError({ status: 403, code: "forbidden", message: "仅拥有者可删除" })
    ).toBe("You don't have permission to do that.");
    expect(localizeApiError({ status: 429, message: "请求过于频繁，请稍后再试" })).toBe(
      "Too many requests. Please slow down and try again."
    );
    expect(localizeApiError({ status: 418, message: "未知中文错误" })).toBe(
      "Request failed. Please try again."
    );
    expect(localizeApiError({ code: "upstream_quota", message: "中文" })).toBe(
      "The model provider is out of quota or rate-limited. Try again later, or contact an administrator if it persists."
    );
  });

  it("returns null when there is no payload", () => {
    expect(localizeApiError(null)).toBeNull();
    expect(localizeApiError(undefined)).toBeNull();
  });
});
