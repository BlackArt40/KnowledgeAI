import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_USERS } from "@/lib/seed/users";

const getDb = vi.fn();
const isDbEnabled = vi.fn();

vi.mock("@/lib/db/prisma", () => ({
  getDb: () => getDb(),
  isDbEnabled: () => isDbEnabled(),
}));

import { assertSeedScriptAllowed } from "./seed-guard";

const freshAssert = async () =>
  (await import("./seed-guard")).assertNoProductionDemoUsers;

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.resetModules();
  getDb.mockReset();
  isDbEnabled.mockReset();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("SEED_DEMO", "false");
  vi.stubEnv("ALLOW_PRODUCTION_DEMO_SEED", "false");
  vi.stubEnv("ALLOW_DEMO_USERS_IN_PRODUCTION", "false");
});

describe("assertSeedScriptAllowed (prisma/seed.ts guard)", () => {
  it("非生产环境默认允许（无需 SEED_DEMO）", () => {
    for (const env of ["development", "test", undefined]) {
      expect(() =>
        assertSeedScriptAllowed({ NODE_ENV: env } as NodeJS.ProcessEnv)
      ).not.toThrow();
    }
  });

  it("生产环境默认拒绝，即使只设置其中一个确认变量也拒绝", () => {
    expect(() => assertSeedScriptAllowed({ NODE_ENV: "production" })).toThrow(
      /SEED_DEMO=true.*ALLOW_PRODUCTION_DEMO_SEED=true/
    );
    expect(() =>
      assertSeedScriptAllowed({ NODE_ENV: "production", SEED_DEMO: "true" })
    ).toThrow();
    expect(() =>
      assertSeedScriptAllowed({
        NODE_ENV: "production",
        ALLOW_PRODUCTION_DEMO_SEED: "true",
      })
    ).toThrow();
  });

  it("生产环境双重确认同时开启时放行", () => {
    expect(() =>
      assertSeedScriptAllowed({
        NODE_ENV: "production",
        SEED_DEMO: "true",
        ALLOW_PRODUCTION_DEMO_SEED: "true",
      })
    ).not.toThrow();
  });
});

describe("assertNoProductionDemoUsers (startup guard)", () => {
  it("非生产环境跳过（不查询 DB）", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@localhost:5432/db");
    await expect((await freshAssert())()).resolves.toBeUndefined();
    expect(getDb).not.toHaveBeenCalled();
  });

  it("生产环境但未启用 DB（无 DATABASE_URL）时跳过", async () => {
    vi.stubEnv("NODE_ENV", "production");
    isDbEnabled.mockReturnValue(false);
    await expect((await freshAssert())()).resolves.toBeUndefined();
    expect(getDb).not.toHaveBeenCalled();
  });

  it("生产 + 无豁免 + 有演示账号时抛错拒绝启动", async () => {
    vi.stubEnv("NODE_ENV", "production");
    isDbEnabled.mockReturnValue(true);
    const findFirst = vi.fn().mockResolvedValue({ email: "owner@knowledgeai.dev" });
    getDb.mockResolvedValue({ user: { findFirst } });

    await expect((await freshAssert())()).rejects.toThrow(
      /ALLOW_DEMO_USERS_IN_PRODUCTION=true/
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { email: { in: DEMO_USERS.map((u) => u.email) } },
      select: { email: true },
    });
  });

  it("生产 + 有豁免时直接放行（不查询 DB）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALLOW_DEMO_USERS_IN_PRODUCTION", "true");
    await expect((await freshAssert())()).resolves.toBeUndefined();
    expect(getDb).not.toHaveBeenCalled();
  });

  it("生产 + 干净 DB 放行，且判定在进程内只查询一次", async () => {
    vi.stubEnv("NODE_ENV", "production");
    isDbEnabled.mockReturnValue(true);
    const findFirst = vi.fn().mockResolvedValue(null);
    getDb.mockResolvedValue({ user: { findFirst } });

    const assertFn = await freshAssert();
    await expect(assertFn()).resolves.toBeUndefined();
    await expect(assertFn()).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it("查询异常（表未迁移 / DB 暂不可达）或 client 为 null 时仅记录日志不阻断", async () => {
    vi.stubEnv("NODE_ENV", "production");
    isDbEnabled.mockReturnValue(true);

    const findFirst = vi.fn().mockRejectedValue(new Error('relation "User" does not exist'));
    getDb.mockResolvedValueOnce({ user: { findFirst } });
    await expect((await freshAssert())()).resolves.toBeUndefined();

    vi.resetModules();
    getDb.mockResolvedValueOnce(null);
    await expect((await freshAssert())()).resolves.toBeUndefined();
  });
});
