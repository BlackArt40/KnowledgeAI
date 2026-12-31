// API 错误码目录守卫：每个错误码 / 状态兜底的 i18n key 必须在 zh-CN 与 en
// 两份语言包里都存在且译文不同（smoke 的 key 树对齐检查的本地快速版本）。
import { describe, expect, it } from "vitest";
import zh from "./i18n/messages/zh-CN.json";
import en from "./i18n/messages/en.json";
import {
  API_ERROR_GENERIC_KEY,
  API_ERROR_I18N_KEYS,
  API_ERROR_STATUS_KEYS,
  isApiErrorCode,
} from "./errors";

function lookup(pack: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce(
      (o: unknown, p) =>
        o && typeof o === "object" ? (o as Record<string, unknown>)[p] : undefined,
      pack
    );
}

describe("API error code catalog", () => {
  const keys = [
    ...Object.values(API_ERROR_I18N_KEYS),
    ...Object.values(API_ERROR_STATUS_KEYS),
    API_ERROR_GENERIC_KEY,
  ];

  it("every catalog key resolves in both locales with distinct translations", () => {
    for (const key of keys) {
      const zhVal = lookup(zh, key);
      const enVal = lookup(en, key);
      expect(zhVal, `missing zh translation for ${key}`).toBeTypeOf("string");
      expect(enVal, `missing en translation for ${key}`).toBeTypeOf("string");
      expect(enVal, `en translation identical to zh for ${key}`).not.toBe(zhVal);
    }
  });

  it("maps the legacy share / stream / chat codes", () => {
    expect(API_ERROR_I18N_KEYS.needPassword).toBe("apiError.needPassword");
    expect(API_ERROR_I18N_KEYS.seats_full).toBe("apiError.seatsFull");
    expect(API_ERROR_I18N_KEYS.version_conflict).toBe("apiError.versionConflict");
    expect(API_ERROR_I18N_KEYS.queue_busy).toBe("apiError.queueBusy");
    expect(API_ERROR_I18N_KEYS.upstream_quota).toBe("apiError.upstreamQuota");
  });

  it("narrows only codes registered in the catalog", () => {
    expect(isApiErrorCode("conflict")).toBe(true);
    expect(isApiErrorCode("invalid_body")).toBe(true);
    expect(isApiErrorCode("toString")).toBe(false);
    expect(isApiErrorCode("unregistered_code")).toBe(false);
    expect(isApiErrorCode(undefined)).toBe(false);
    expect(isApiErrorCode(400)).toBe(false);
  });

  it("falls back by HTTP status when no code is present", () => {
    expect(API_ERROR_STATUS_KEYS[401]).toBe("apiError.unauthorized");
    expect(API_ERROR_STATUS_KEYS[429]).toBe("apiError.rateLimited");
    expect(API_ERROR_STATUS_KEYS[503]).toBe("apiError.serviceUnavailable");
  });
});
