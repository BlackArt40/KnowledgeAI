// 批 3 单测补充：health/deps 的必需依赖判据（覆盖率门禁补口）。
// 只锁 missingRequiredDeps() 的两个分支：缺必需依赖时列出缺失项、配齐时返回空。
import { describe, it, expect, vi, afterEach } from "vitest";
import { missingRequiredDeps } from "./deps";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("missingRequiredDeps (批 3)", () => {
  it("缺少 DB / Redis 时返回对应缺失项", () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("REDIS_URL", "");
    expect(missingRequiredDeps()).toEqual(["db", "redis"]);
  });

  it("依赖齐备时返回空数组", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost:5432/kai");
    vi.stubEnv("REDIS_URL", "redis://localhost:6379");
    expect(missingRequiredDeps()).toEqual([]);
  });
});
