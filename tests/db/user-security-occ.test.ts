// UserSecurity.version 真库验收：OCC 条件更新、P2002 唯一约束映射、TOTP secret 加密落库与
// 水合解密 + version 恢复、并发 OCC 只有一个赢家、外键错误不被吞掉。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { createPgAdapter } from "@/lib/db/adapter";
import { persistSecurityState, persistUser, UserVersionConflictError } from "@/lib/db/persist";
import { hydrateSecurityStates } from "@/lib/db/hydrate/identity";
import { decryptFromString } from "@/lib/crypto";
import { start2FAEnrollment, verify2FAEnrollment, verify2FALogin, getSecurity } from "@/lib/security/store";
import { generateTOTP } from "@/lib/security/totp";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;

const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "") });
const PREFIX = `sec_occ_${Date.now().toString(36)}`;

const baseState = {
  twoFactor: {
    enabled: true,
    method: "app",
    secret: "JBSWY3DPEHPK3PXP",
    backupCodes: ["hash_backup_1"],
    enrolledAt: Date.now(),
    pendingSecret: "KRSXG5DSMFRW4ZLE",
    pendingBackupCodes: ["hash_pending_1"],
    lastUsedStep: 42,
  },
  sessions: [{ id: "ses_1", current: true, device: "Mac", browser: "Chrome", ip: "127.0.0.1", location: "本地", lastActive: Date.now() }],
  loginHistory: [],
  privacy: { analytics: true, crashReports: true, trainingOptIn: false, dataRetentionDays: 90 },
};

async function createParentUser(id: string): Promise<void> {
  await persistUser(
    {
      id,
      email: `${id}@example.test`,
      name: "sec occ",
      passwordHash: "pbkdf2$x",
      role: "editor",
      status: "active",
      createdAt: Date.now(),
      lastLoginAt: null,
    },
    { create: true }
  );
}

suite("UserSecurity OCC persistence (real Postgres)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
    await prisma.$disconnect();
  });

  it("create(version=1) 加密 secret，OCC 递增 version，过期 expectedVersion 与重复 create 均抛冲突", async () => {
    const id = `${PREFIX}_basic`;
    await createParentUser(id);

    await persistSecurityState(id, baseState, { expectedVersion: 0 });
    let row = await prisma.userSecurity.findUniqueOrThrow({ where: { userId: id } });
    expect(row.version).toBe(1);
    const tf1 = row.twoFactor as Record<string, unknown>;
    expect(tf1.secret).not.toBe(baseState.twoFactor.secret);
    expect(decryptFromString(tf1.secret as string)).toBe(baseState.twoFactor.secret);
    expect(decryptFromString(tf1.pendingSecret as string)).toBe(baseState.twoFactor.pendingSecret);

    const updated = { ...baseState, privacy: { ...baseState.privacy, analytics: false } };
    await persistSecurityState(id, updated, { expectedVersion: 1 });
    row = await prisma.userSecurity.findUniqueOrThrow({ where: { userId: id } });
    expect(row.version).toBe(2);
    expect((row.privacy as Record<string, unknown>).analytics).toBe(false);

    await expect(persistSecurityState(id, baseState, { expectedVersion: 1 })).rejects.toBeInstanceOf(
      UserVersionConflictError
    );
    await expect(persistSecurityState(id, baseState, { expectedVersion: 0 })).rejects.toBeInstanceOf(
      UserVersionConflictError
    );

    // 水合把密文解回明文并把 DB version 带入内存
    await hydrateSecurityStates();
    const store = (globalThis as unknown as {
      __KAI_SECURITY_STORE__: { byUser: Map<string, { version?: number; twoFactor: { secret: string | null } }> };
    }).__KAI_SECURITY_STORE__;
    const st = store.byUser.get(id);
    expect(st?.version).toBe(2);
    expect(st?.twoFactor.secret).toBe(baseState.twoFactor.secret);
  });

  it("并发两个相同 expectedVersion 的 OCC 更新只有一个成功", async () => {
    const id = `${PREFIX}_race`;
    await createParentUser(id);
    await persistSecurityState(id, baseState, { expectedVersion: 0 });
    await persistSecurityState(id, baseState, { expectedVersion: 1 }); // → version 2

    const settled = await Promise.allSettled([
      persistSecurityState(id, { ...baseState, privacy: { ...baseState.privacy, dataRetentionDays: 30 } }, { expectedVersion: 2 }),
      persistSecurityState(id, { ...baseState, privacy: { ...baseState.privacy, dataRetentionDays: 60 } }, { expectedVersion: 2 }),
    ]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(UserVersionConflictError);

    const row = await prisma.userSecurity.findUniqueOrThrow({ where: { userId: id } });
    expect(row.version).toBe(3);
    expect([30, 60]).toContain((row.privacy as Record<string, number>).dataRetentionDays);
  });

  it("不存在的父用户触发外键异常原样抛出（非 UserVersionConflictError），删除 User 级联清理", async () => {
    await expect(
      persistSecurityState(`${PREFIX}_ghost`, baseState, { expectedVersion: 0 })
    ).rejects.toSatisfy((err: unknown) => err instanceof Error && !(err instanceof UserVersionConflictError));

    const id = `${PREFIX}_cascade`;
    await createParentUser(id);
    await persistSecurityState(id, baseState, { expectedVersion: 0 });
    await prisma.user.delete({ where: { id } });
    expect(await prisma.userSecurity.findUnique({ where: { userId: id } })).toBeNull();
  });
  it("经 security/store.ts 端到端落库：开启 2FA → 重启重新水合 → TOTP 防重放且 OCC 版本连续", async () => {
    const id = `${PREFIX}_e2e`;
    await createParentUser(id);

    const enroll = await start2FAEnrollment(id, `${id}@example.test`);
    expect(enroll.secret).toBeTruthy();
    const pendingRow = await prisma.userSecurity.findUniqueOrThrow({ where: { userId: id } });
    expect(pendingRow.version).toBe(1);
    expect(JSON.stringify(pendingRow.twoFactor)).not.toContain(enroll.secret!);

    expect(await verify2FAEnrollment(id, generateTOTP(enroll.secret!))).toBe(true);
    const enabledRow = await prisma.userSecurity.findUniqueOrThrow({ where: { userId: id } });
    expect(enabledRow.version).toBe(2);
    expect(getSecurity(id).twoFactor.enabled).toBe(true);

    // Simulate process restart: drop memory store and hydrate from DB.
    (globalThis as Record<string, unknown>).__KAI_SECURITY_STORE__ = undefined;
    await hydrateSecurityStates();
    expect(getSecurity(id).twoFactor.enabled).toBe(true);
    expect(getSecurity(id).twoFactor.backupCodesRemaining).toBe(8);

    // Next time-step TOTP code succeeds once (DB commit + version bump), replay rejected without write.
    const nextCode = generateTOTP(enroll.secret!, Date.now() + 30_000);
    expect(await verify2FALogin(id, nextCode)).toBe(true);
    expect(await verify2FALogin(id, nextCode)).toBe(false);
    const finalRow = await prisma.userSecurity.findUniqueOrThrow({ where: { userId: id } });
    expect(finalRow.version).toBe(3);

    (globalThis as Record<string, unknown>).__KAI_SECURITY_STORE__ = undefined;
  });
});
