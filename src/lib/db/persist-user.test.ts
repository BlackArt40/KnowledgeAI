import { beforeEach, describe, expect, it, vi } from "vitest";
import { persistUser, persistSecurityState, touchUserLastLogin, UserVersionConflictError } from "@/lib/db/persist/identity";
import { decryptFromString } from "@/lib/crypto";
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
    userSecurity: {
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

const securityStateInput = {
  twoFactor: {
    enabled: true,
    method: "app",
    secret: "JBSWY3DPEHPK3PXP",
    backupCodes: ["hash1"],
    enrolledAt: 1_700_000_000_000,
    pendingSecret: "PENDINGSECRETBASE32",
    pendingBackupCodes: ["hash2"],
    lastUsedStep: 12345,
  },
  sessions: [{ id: "ses_1" }],
  loginHistory: [{ id: "log_1" }],
  privacy: { analytics: true },
};

describe("persistSecurityState (DB-first + UserSecurity.version OCC)", () => {
  let db: ReturnType<typeof fakeDb>;

  beforeEach(() => {
    db = fakeDb();
    isDbEnabledMock.mockReset().mockReturnValue(true);
    getDbMock.mockReset().mockResolvedValue(db as never);
  });

  it("demo 模式不触碰 DB；DB 开启但 getDb 返回 null 时抛错", async () => {
    isDbEnabledMock.mockReturnValue(false);
    await persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 0 });
    expect(getDbMock).not.toHaveBeenCalled();

    isDbEnabledMock.mockReturnValue(true);
    getDbMock.mockResolvedValue(null);
    await expect(persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 0 })).rejects.toThrow("client unavailable");
    await expect(persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 1 })).rejects.toThrow("client unavailable");
  });

  it("expectedVersion=0 走 create(version:1) 并加密 secret/pendingSecret；P2002 映射为版本冲突", async () => {
    await persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 0 });
    const arg = db.userSecurity.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(arg.data.userId).toBe("usr_sec");
    expect(arg.data.version).toBe(1);
    const tf = arg.data.twoFactor as { secret: string; pendingSecret: string };
    expect(tf.secret).not.toBe(securityStateInput.twoFactor.secret);
    expect(decryptFromString(tf.secret)).toBe(securityStateInput.twoFactor.secret);
    expect(decryptFromString(tf.pendingSecret)).toBe(securityStateInput.twoFactor.pendingSecret);
    expect(db.userSecurity.updateMany).not.toHaveBeenCalled();

    db.userSecurity.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    await expect(persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 0 })).rejects.toBeInstanceOf(
      UserVersionConflictError
    );

    const other = new Error("fk violated");
    db.userSecurity.create.mockRejectedValueOnce(other);
    await expect(persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 0 })).rejects.toBe(other);
  });

  it("expectedVersion>=1 走 updateMany 条件更新；count!=1 与其他 DB 异常均抛出", async () => {
    await persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 4 });
    expect(db.userSecurity.updateMany).toHaveBeenCalledWith({
      where: { userId: "usr_sec", version: 4 },
      data: expect.objectContaining({ version: 5 }),
    });
    expect(db.userSecurity.create).not.toHaveBeenCalled();

    db.userSecurity.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 4 })).rejects.toBeInstanceOf(
      UserVersionConflictError
    );

    const failure = new Error("connection lost");
    db.userSecurity.updateMany.mockRejectedValueOnce(failure);
    await expect(persistSecurityState("usr_sec", securityStateInput, { expectedVersion: 4 })).rejects.toBe(failure);
  });
});
