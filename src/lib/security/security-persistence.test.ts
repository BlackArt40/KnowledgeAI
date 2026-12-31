// UserSecurity DB-first + OCC 验收：persistSecurityState 失败时内存与 version 不变、
// 重试可恢复；NO-OP 路径不写库不递增版本；TOTP/恢复码在按用户写锁内原子单次消费；
// 副作用（JTI 拉黑、2FA 失败计数清零）只在 DB 提交后发生；version 不对 API 暴露。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateTOTP } from "./totp";
import {
  addSession,
  disable2FA,
  ensureCurrentSession,
  exportData,
  getSecurity,
  hydrateSecurityState,
  is2FAEnabled,
  is2FAVerificationLocked,
  recordLogin,
  revokeAllSessions,
  revokeSession,
  runRetentionCleanup,
  start2FAEnrollment,
  updatePrivacy,
  verify2FAEnrollment,
  verify2FALogin,
  deleteSecurityData,
} from "./store";
import { UserVersionConflictError } from "@/lib/db/persist";
import { isJtiRevoked } from "@/lib/jti-blacklist";

const mocks = vi.hoisted(() => ({
  persistSecurityState: vi.fn(),
  deleteSecurityStateFromDb: vi.fn(),
}));

vi.mock("@/lib/db/persist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/persist")>()),
  persistSecurityState: mocks.persistSecurityState,
  deleteSecurityStateFromDb: mocks.deleteSecurityStateFromDb,
}));

const info = { device: "Desktop", browser: "Test", ip: "127.0.0.1", location: "本地" };

interface RawUserState {
  version?: number;
  twoFactor: { secret: string | null; pendingSecret: string | null; lastUsedStep?: number | null };
}

function rawState(userId: string): RawUserState | undefined {
  const g = globalThis as unknown as {
    __KAI_SECURITY_STORE__?: { byUser: Map<string, RawUserState> };
  };
  return g.__KAI_SECURITY_STORE__?.byUser.get(userId);
}

function memVersion(userId: string): number {
  return rawState(userId)?.version ?? 0;
}

function nextStepMs(): number {
  return (Math.floor(Date.now() / 30_000) + 1) * 30_000 + 1_000;
}

async function enroll(userId: string): Promise<{ secret: string; backupCodes: string[] }> {
  const e = await start2FAEnrollment(userId, `${userId}@example.dev`);
  expect(await verify2FAEnrollment(userId, generateTOTP(e.secret, Date.now()))).toBe(true);
  return { secret: e.secret, backupCodes: e.backupCodes };
}

beforeEach(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.__KAI_SECURITY_STORE__ = undefined;
  g.__KAI_2FA_LOCKOUT__ = undefined;
  delete g.__KAI_REVOKED_JTI__;
  mocks.persistSecurityState.mockReset().mockResolvedValue(undefined);
  mocks.deleteSecurityStateFromDb.mockReset().mockResolvedValue(true);
});

describe("security store DB-first + OCC", () => {
  it("start2FAEnrollment 写库失败不污染内存与版本，重试成功", async () => {
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(start2FAEnrollment("usr_a", "a@example.dev")).rejects.toThrow("pg down");
    expect(rawState("usr_a")?.twoFactor.pendingSecret ?? null).toBeNull();
    expect(memVersion("usr_a")).toBe(0);

    const e = await start2FAEnrollment("usr_a", "a@example.dev");
    expect(e.secret).toBe(rawState("usr_a")!.twoFactor.pendingSecret);
    expect(memVersion("usr_a")).toBe(1);
    expect(mocks.persistSecurityState).toHaveBeenNthCalledWith(
      2,
      "usr_a",
      expect.objectContaining({ twoFactor: expect.objectContaining({ pendingSecret: e.secret }) }),
      { expectedVersion: 0 }
    );
  });

  it("verify2FAEnrollment 写库失败保持未启用与 pendingSecret，重试同码成功并清零失败计数", async () => {
    const u = "usr_enroll_db";
    const e = await start2FAEnrollment(u, "e@example.dev");
    const code = generateTOTP(e.secret, Date.now());
    // 先制造一次失败计数，验证成功后才会 clear2FAFailures
    expect(await verify2FAEnrollment(u, "000000")).toBe(false);
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(verify2FAEnrollment(u, code)).rejects.toThrow("pg down");
    expect(is2FAEnabled(u)).toBe(false);
    expect(rawState(u)!.twoFactor.pendingSecret).toBe(e.secret);
    expect(memVersion(u)).toBe(1);

    expect(await verify2FAEnrollment(u, code)).toBe(true);
    expect(is2FAEnabled(u)).toBe(true);
    expect(memVersion(u)).toBe(2);
    expect((globalThis as unknown as Record<string, Map<string, unknown>>).__KAI_2FA_LOCKOUT__!.has(u)).toBe(false);
  });

  it("verify2FALogin 写库失败不推进 lastUsedStep、不消费恢复码，重试仍可用", async () => {
    const u = "usr_login_db";
    const { secret, backupCodes } = await enroll(u);
    const code = generateTOTP(secret, nextStepMs());
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(verify2FALogin(u, code)).rejects.toThrow("pg down");
    expect(memVersion(u)).toBe(2);

    // 重试同一 TOTP 成功（若上次错误推进了 lastUsedStep，这里会被重放保护拒绝）
    expect(await verify2FALogin(u, code)).toBe(true);
    expect(memVersion(u)).toBe(3);
    expect(await verify2FALogin(u, code)).toBe(false); // replay rejected, no DB write
    expect(mocks.persistSecurityState).toHaveBeenCalledTimes(4); // enroll×2 + 2 successful login writes

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(verify2FALogin(u, backupCodes[0]!)).rejects.toThrow("pg down");
    expect(getSecurity(u).twoFactor.backupCodesRemaining).toBe(8);
    expect(await verify2FALogin(u, backupCodes[0]!)).toBe(true);
    expect(getSecurity(u).twoFactor.backupCodesRemaining).toBe(7);
  });

  it("disable2FA / addSession / recordLogin / updatePrivacy 写库失败均不改动内存与版本", async () => {
    const u = "usr_misc_db";
    await enroll(u);
    const v2 = memVersion(u);

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(disable2FA(u)).rejects.toThrow("pg down");
    expect(is2FAEnabled(u)).toBe(true);
    expect(memVersion(u)).toBe(v2);

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(addSession(u, info)).rejects.toThrow("pg down");
    expect(getSecurity(u).sessions).toHaveLength(0);
    expect(memVersion(u)).toBe(v2);

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(recordLogin(u, { ...info, success: true })).rejects.toThrow("pg down");
    expect(getSecurity(u).loginHistory).toHaveLength(0);
    expect(memVersion(u)).toBe(v2);

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(updatePrivacy(u, { analytics: false })).rejects.toThrow("pg down");
    expect(getSecurity(u).privacy.analytics).toBe(true);
    expect(memVersion(u)).toBe(v2);

    // 重试恢复
    await updatePrivacy(u, { analytics: false });
    expect(getSecurity(u).privacy.analytics).toBe(false);
    expect(memVersion(u)).toBe(v2 + 1);
  });

  it("NO-OP 路径不写 DB 也不递增版本（ensureCurrentSession 已有当前会话 / revoke 空操作）", async () => {
    const u = "usr_noop";
    await ensureCurrentSession(u, info);
    expect(memVersion(u)).toBe(1);
    await ensureCurrentSession(u, info);
    expect(memVersion(u)).toBe(1);
    expect(mocks.persistSecurityState).toHaveBeenCalledTimes(1);

    await revokeSession(u, "ses_missing");
    await revokeAllSessions(u); // 仅剩 current 会话，无其他会话可撤
    expect(memVersion(u)).toBe(1);
    expect(mocks.persistSecurityState).toHaveBeenCalledTimes(1);
  });

  it("revokeSession / revokeAllSessions 写库失败不撤内存会话也不拉黑 JTI，成功后才拉黑", async () => {
    const u = "usr_revoke_db";
    const first = await addSession(u, info);
    const second = await addSession(u, info); // second[0] is current, second[1] non-current
    const currentId = second[0]!.id;
    const oldId = first[0]!.id;
    expect(oldId).not.toBe(currentId);
    const v = memVersion(u);

    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(revokeSession(u, oldId)).rejects.toThrow("pg down");
    expect(getSecurity(u).sessions).toHaveLength(2);
    expect(isJtiRevoked(oldId)).toBe(false);
    expect(memVersion(u)).toBe(v);

    await revokeSession(u, oldId);
    expect(getSecurity(u).sessions).toHaveLength(1);
    expect(isJtiRevoked(oldId)).toBe(true);
    expect(memVersion(u)).toBe(v + 1);

    await addSession(u, info);
    mocks.persistSecurityState.mockRejectedValueOnce(new Error("pg down"));
    await expect(revokeAllSessions(u)).rejects.toThrow("pg down");
    expect(getSecurity(u).sessions).toHaveLength(2);
    expect(memVersion(u)).toBe(v + 2);

    await revokeAllSessions(u);
    expect(getSecurity(u).sessions).toHaveLength(1);
    expect(isJtiRevoked(currentId)).toBe(true);
    expect(isJtiRevoked(getSecurity(u).sessions[0]!.id)).toBe(false);
  });

  it("错误 TOTP / 重放码不写库、立即累加内存失败计数，锁定后正确码也在写库前拒绝", async () => {
    const u = "usr_lockout_db";
    const { secret } = await enroll(u);
    mocks.persistSecurityState.mockClear();
    const wrong = generateTOTP(secret, (Math.floor(Date.now() / 30_000) - 10) * 30_000);
    for (let i = 0; i < 4; i++) {
      expect(await verify2FALogin(u, wrong)).toBe(false);
    }
    const lockMap = (globalThis as unknown as Record<string, Map<string, { fails: number }>>).__KAI_2FA_LOCKOUT__!;
    expect(lockMap.get(u)!.fails).toBe(4);
    expect(mocks.persistSecurityState).not.toHaveBeenCalled();

    expect(await verify2FALogin(u, wrong)).toBe(false); // 5th → locked
    expect(is2FAVerificationLocked(u)).toBe(true);
    expect(await verify2FALogin(u, generateTOTP(secret, nextStepMs()))).toBe(false);
    expect(mocks.persistSecurityState).not.toHaveBeenCalled();

    // 并发同一 TOTP 码：只有一个成功
    await disable2FA(u);
    const e2 = await enroll(u);
    mocks.persistSecurityState.mockClear();
    const loginCode = generateTOTP(e2.secret, nextStepMs());
    const [r1, r2] = await Promise.all([verify2FALogin(u, loginCode), verify2FALogin(u, loginCode)]);
    expect([r1, r2].sort()).toEqual([false, true]);
  });

  it("慢写库（10ms 延迟）下并发 TOTP 与恢复码均严格单次成功", async () => {
    const u = "usr_slow_totp";
    const { secret, backupCodes } = await enroll(u);
    mocks.persistSecurityState.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

    const code = generateTOTP(secret, nextStepMs());
    const totpResults = await Promise.all([verify2FALogin(u, code), verify2FALogin(u, code), verify2FALogin(u, code)]);
    expect(totpResults.filter(Boolean)).toHaveLength(1);
    expect(memVersion(u)).toBe(3); // enroll(start+verify)=v2 + 1 login = v3

    const backup = backupCodes[0]!;
    const backupResults = await Promise.all([
      verify2FALogin(u, backup),
      verify2FALogin(u, backup),
      verify2FALogin(u, backup),
    ]);
    expect(backupResults.filter(Boolean)).toHaveLength(1);
    expect(getSecurity(u).twoFactor.backupCodesRemaining).toBe(7);
    expect(memVersion(u)).toBe(4);
  });

  it("不同用户写库互不阻塞；同用户并发 addSession 串行化不丢会话", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    let startedA!: () => void;
    const startedGate = new Promise<void>((r) => { startedA = r; });
    mocks.persistSecurityState.mockImplementationOnce(async () => {
      startedA();
      await gateA;
    });

    const pa = addSession("usr_a", info);
    await startedGate;
    await updatePrivacy("usr_b", { analytics: false }); // 不被 A 的慢写阻塞
    expect(getSecurity("usr_b").privacy.analytics).toBe(false);
    expect(memVersion("usr_a")).toBe(0);
    releaseA();
    await pa;
    expect(memVersion("usr_a")).toBe(1);

    mocks.persistSecurityState.mockClear();
    await Promise.all(Array.from({ length: 6 }, () => addSession("usr_ser", info)));
    expect(getSecurity("usr_ser").sessions).toHaveLength(6);
    expect(memVersion("usr_ser")).toBe(6);
    const expectedVersions = mocks.persistSecurityState.mock.calls.map((c) => (c[2] as { expectedVersion: number }).expectedVersion);
    expect(expectedVersions).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("hydrateSecurityState 带入 DB version，OCC 冲突抛 UserVersionConflictError 且不改内存", async () => {
    const base = getSecurity("usr_hyd");
    hydrateSecurityState("usr_hyd", { ...base, privacy: { ...base.privacy, analytics: true } }, 7);
    await updatePrivacy("usr_hyd", { analytics: false });
    expect(mocks.persistSecurityState).toHaveBeenLastCalledWith(
      "usr_hyd",
      expect.anything(),
      { expectedVersion: 7 }
    );
    expect(memVersion("usr_hyd")).toBe(8);

    mocks.persistSecurityState.mockRejectedValueOnce(new UserVersionConflictError("usr_hyd"));
    await expect(updatePrivacy("usr_hyd", { analytics: true })).rejects.toBeInstanceOf(UserVersionConflictError);
    expect(getSecurity("usr_hyd").privacy.analytics).toBe(false);
    expect(memVersion("usr_hyd")).toBe(8);

    // 未传 version 默认 1
    hydrateSecurityState("usr_hyd2", base);
    await updatePrivacy("usr_hyd2", { analytics: false });
    expect(mocks.persistSecurityState).toHaveBeenLastCalledWith("usr_hyd2", expect.anything(), { expectedVersion: 1 });
  });

  it("getSecurity / exportData / snapshot 不暴露内部 version 字段", async () => {
    const u = "usr_ver_hide";
    await addSession(u, info);
    expect(memVersion(u)).toBe(1);
    const sec = getSecurity(u);
    expect("version" in sec).toBe(false);
    expect("version" in sec.twoFactor).toBe(false);
    const exported = JSON.parse(exportData(u)) as Record<string, unknown>;
    expect("version" in exported).toBe(false);
    expect(JSON.stringify(exported)).not.toContain('"version"');
  });

  it("runRetentionCleanup await 裁剪历史，deleteSecurityData DB 失败保留内存", async () => {
    const u = "usr_trim";
    await addSession(u, info);
    await recordLogin(u, { ...info, success: true });
    // 手工注入一条过期记录后直接触发清理（裁剪自身走 DB-first）
    const raw = rawState(u) as unknown as { loginHistory: { ts: number }[] };
    raw.loginHistory.push({ ts: Date.now() - 400 * 86400_000 });
    const r = await runRetentionCleanup(u);
    expect(r.trimmedLogins).toBeGreaterThanOrEqual(1);
    expect(getSecurity(u).loginHistory.every((e) => e.ts >= Date.now() - 91 * 86400_000)).toBe(true);

    const beforeSessions = getSecurity(u).sessions.length;
    mocks.deleteSecurityStateFromDb.mockResolvedValueOnce(false);
    await expect(deleteSecurityData(u)).rejects.toThrow();
    expect(getSecurity(u).sessions.length).toBe(beforeSessions);
  });
});
