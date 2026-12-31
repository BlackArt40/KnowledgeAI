import { beforeEach, describe, expect, it, vi } from "vitest";
import { persistUser, touchUserLastLogin, UserVersionConflictError } from "@/lib/db/persist/identity";
import { getDb, isDbEnabled } from "@/lib/db/prisma";

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: vi.fn(),
  getDb: vi.fn(),
}));

const isDbEnabledMock = vi.mocked(isDbEnabled);
const getDbMock = vi.mocked(getDb);

const baseUser = {
  id: "usr_p_test",
  email: "p@example.test",
  name: "测试",
  passwordHash: "hash",
  role: "editor",
  status: "active",
  createdAt: 1_700_000_000_000,
  lastLoginAt: null,
};

function fakeDb() {
  return {
    user: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

describe("persistUser (P0-5 DB-first + OCC)", () => {
  let db: ReturnType<typeof fakeDb>;

  beforeEach(() => {
    db = fakeDb();
    isDbEnabledMock.mockReset().mockReturnValue(true);
    getDbMock.mockReset().mockResolvedValue(db as never);
  });

  it("无 DB（demo 模式）直接返回且不触碰客户端", async () => {
    isDbEnabledMock.mockReturnValue(false);
    await expect(persistUser(baseUser, { create: true })).resolves.toBeUndefined();
    expect(getDbMock).not.toHaveBeenCalled();
  });

  it("DB 已启用但客户端不可用（null）时抛错而不是静默成功", async () => {
    getDbMock.mockResolvedValue(null);
    await expect(persistUser(baseUser, { create: true })).rejects.toThrow("client unavailable");
    await expect(persistUser(baseUser, { expectedVersion: 1 })).rejects.toThrow("client unavailable");
    await expect(touchUserLastLogin(baseUser.id, Date.now())).rejects.toThrow("client unavailable");
  });

  it("create 模式走 db.user.create 并写入初始 version=1", async () => {
    await persistUser({ ...baseUser, role: "admin", status: "banned", lastLoginAt: 1_700_000_000_500 }, { create: true });
    expect(db.user.create).toHaveBeenCalledTimes(1);
    const arg = db.user.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(arg.data).toMatchObject({ id: baseUser.id, role: "ADMIN", status: "BANNED", version: 1 });
    expect(arg.data.lastLoginAt).toEqual(new Date(1_700_000_000_500));
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it("OCC 模式用 updateMany({ where: { id, version } }) 并写入 version+1", async () => {
    db.user.updateMany.mockResolvedValueOnce({ count: 1 });
    await persistUser(baseUser, { expectedVersion: 4 });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: baseUser.id, version: 4 },
      data: expect.objectContaining({ version: 5 }),
    });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("OCC count=0 抛 UserVersionConflictError", async () => {
    db.user.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(persistUser(baseUser, { expectedVersion: 3 })).rejects.toBeInstanceOf(UserVersionConflictError);
    db.user.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(persistUser(baseUser, { expectedVersion: 3 })).rejects.toMatchObject({
      name: "UserVersionConflictError",
      userId: baseUser.id,
    });
  });

  it("数据库异常直接向上抛出（不再 catch 吞错）", async () => {
    const failure = new Error("connection reset");
    db.user.create.mockRejectedValueOnce(failure);
    await expect(persistUser(baseUser, { create: true })).rejects.toBe(failure);
    db.user.updateMany.mockRejectedValueOnce(failure);
    await expect(persistUser(baseUser, { expectedVersion: 1 })).rejects.toBe(failure);
  });

  it("touchUserLastLogin 只更新 lastLoginAt 列且不递增 version", async () => {
    const ts = 1_700_000_123_456;
    await touchUserLastLogin(baseUser.id, ts);
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: baseUser.id },
      data: { lastLoginAt: new Date(ts) },
    });

    db.user.updateMany.mockRejectedValueOnce(new Error("timeout"));
    await expect(touchUserLastLogin(baseUser.id, ts)).rejects.toThrow("timeout");

    isDbEnabledMock.mockReturnValue(false);
    db.user.updateMany.mockClear();
    await touchUserLastLogin(baseUser.id, ts);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });
});
