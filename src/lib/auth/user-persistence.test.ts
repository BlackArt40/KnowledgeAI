// P0-5 验收单测：用户身份/密码/角色/封禁/令牌/OAuth 绑定写入在 DB 失败时不污染内存，
// 成功前不落内存；并发单次令牌消费；lastLoginAt 有限重试。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createUser,
  createOAuthUser,
  updateUser,
  updateUserPersisted,
  setUserRole,
  setUserStatus,
  findUserByEmail,
  getUserById,
  listUsers,
  verifyCredentials,
  deleteUser,
  sanitize,
  DEMO_PASSWORD,
} from "@/lib/auth/store";
import {
  issuePasswordReset,
  resetPassword,
  consumePasswordReset,
  RESET_ERROR_INVALID,
} from "@/lib/auth/password-reset";
import {
  issueEmailVerification,
  verifyEmail,
  consumeEmailVerification,
  VERIFY_ERROR_INVALID,
} from "@/lib/auth/email-verify";
import { linkOauthToUser, unlinkOauthProvider, upsertOauthUser } from "@/lib/auth/oauth-link";
import { UserVersionConflictError } from "@/lib/db/persist";
import { getSecurity, addSession } from "@/lib/security/store";
import { clientInfoFromRequest } from "@/lib/security/ua";

const mocks = vi.hoisted(() => ({
  persistUser: vi.fn(),
  touchUserLastLogin: vi.fn(),
  deleteUserFromDb: vi.fn(),
}));

vi.mock("@/lib/db/persist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/persist")>()),
  persistUser: mocks.persistUser,
  touchUserLastLogin: mocks.touchUserLastLogin,
  deleteUserFromDb: mocks.deleteUserFromDb,
}));

const googleProfile = {
  provider: "google" as const,
  providerUserId: "g-sub-123",
  email: "editor@knowledgeai.dev",
  name: "Editor",
};

beforeEach(() => {
  const g = globalThis as unknown as { __KAI_USER_STORE__?: unknown; __KAI_LOGIN_LOCKOUT__?: unknown };
  g.__KAI_USER_STORE__ = undefined;
  g.__KAI_LOGIN_LOCKOUT__ = new Map();
  mocks.persistUser.mockReset().mockResolvedValue(undefined);
  mocks.touchUserLastLogin.mockReset().mockResolvedValue(undefined);
  mocks.deleteUserFromDb.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createUser / createOAuthUser DB-first", () => {
  it("createUser 在 DB 插入失败时抛错且不写内存，恢复后可重试", async () => {
    const email = "new-db-first@example.test";
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(createUser("新人", email, "password123")).rejects.toThrow("db down");
    expect(findUserByEmail(email)).toBeNull();
    expect(mocks.persistUser).toHaveBeenCalledWith(expect.objectContaining({ email, version: 1 }), { create: true });

    const ok = await createUser("新人", email, "password123");
    expect("id" in ok).toBe(true);
    expect(findUserByEmail(email)).not.toBeNull();
  });

  it("createUser 遇到 P2002 唯一约束冲突返回业务错误且不残留内存索引", async () => {
    const email = "race@example.test";
    mocks.persistUser.mockRejectedValueOnce(Object.assign(new Error("Unique constraint"), { code: "P2002" }));
    const res = await createUser("并发", email, "password123");
    expect(res).toEqual({ error: "该邮箱已被注册" });
    expect(findUserByEmail(email)).toBeNull();
    expect(listUsers()).toHaveLength(4);

    const retry = await createUser("并发", email, "password123");
    expect("id" in retry).toBe(true);
  });

  it("createUser 并发同邮箱只有一个写入内存", async () => {
    mocks.persistUser.mockImplementation(() => new Promise((r) => setTimeout(r, 5)));
    const [a, b] = await Promise.all([
      createUser("甲", "race-same@example.test", "password123"),
      createUser("乙", "race-same@example.test", "password123"),
    ]);
    const results = [a, b];
    expect(results.filter((r) => "error" in r)).toHaveLength(1);
    const winner = results.find((r) => !("error" in r));
    if (!winner || "error" in winner) throw new Error("expected one winner");
    expect(findUserByEmail("race-same@example.test")?.id).toBe(winner.id);
  });

  it("createOAuthUser 在 DB 失败时不写入内存", async () => {
    const email = "oauth-new@example.test";
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(createOAuthUser("O", email, "google", "g-1")).rejects.toThrow("db down");
    expect(findUserByEmail(email)).toBeNull();
    const ok = await createOAuthUser("O", email, "google", "g-1");
    expect("id" in ok && ok.oauthLinks).toEqual({ google: "g-1" });
  });
});

describe("updateUser / role / status DB-first + OCC", () => {
  it("updateUser 在 DB 失败时不改内存、不写脏版本，恢复后可重试", async () => {
    const before = getUserById("usr_editor")!;
    const oldName = before.name;
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(updateUser("usr_editor", { name: "不该生效", locale: "en" })).rejects.toThrow("db down");
    expect(getUserById("usr_editor")!.name).toBe(oldName);
    expect(getUserById("usr_editor")!.version ?? 1).toBe(before.version ?? 1);

    const ok = await updateUser("usr_editor", { name: "生效名字", locale: "en" });
    expect("name" in ok && ok.name).toBe("生效名字");
    expect(getUserById("usr_editor")!.version).toBe(2);
    expect(mocks.persistUser.mock.calls.at(-1)?.[1]).toEqual({ expectedVersion: 1 });
    expect("version" in sanitize(ok as never)).toBe(false);
  });

  it("updateUser 先校验全部字段再落盘：同时改名字+错误密码不会污染名字", async () => {
    const before = getUserById("usr_editor")!;
    const res = await updateUser("usr_editor", {
      name: "半生效名字",
      newPassword: "brandnewpass123",
      currentPassword: "wrong-current",
    });
    expect(res).toEqual({ error: "当前密码不正确" });
    expect(getUserById("usr_editor")!.name).toBe(before.name);
    expect(mocks.persistUser).not.toHaveBeenCalled();

    expect(await updateUser("usr_editor", { name: "   " })).toEqual({ error: "姓名不能为空" });
    expect(await updateUser("usr_editor", { newPassword: "short", currentPassword: DEMO_PASSWORD })).toEqual({ error: "新密码至少 8 位" });
    expect(await updateUser("usr_editor", { newPassword: "brandnewpass123" })).toEqual({
      error: "修改密码需提供当前密码",
    });
    expect(await updateUser("usr_editor", { locale: "fr" })).toEqual({ error: "不支持的语言" });
    expect(await updateUser("usr_missing", { name: "x" })).toEqual({ error: "用户不存在" });
    expect(mocks.persistUser).not.toHaveBeenCalled();

    // OAuth-only 账号无 passwordHash：初始设密码无需当前密码
    const oauthUser = await createOAuthUser("OAuth", "oauth-pwd@example.test", "github", "gh-9");
    if ("error" in oauthUser) throw new Error("expected oauth user created");
    mocks.persistUser.mockClear();
    const setInitial = await updateUser(oauthUser.id, { newPassword: "initialpass123" });
    expect("passwordHash" in setInitial && setInitial.passwordHash?.startsWith("pbkdf2$")).toBe(true);
    expect(mocks.persistUser).toHaveBeenCalledTimes(1);
  });

  it("updateUser 在 OCC 冲突时向上抛冲突且不覆盖内存", async () => {
    const beforeName = getUserById("usr_editor")!.name;
    mocks.persistUser.mockRejectedValueOnce(new UserVersionConflictError("usr_editor"));
    await expect(updateUser("usr_editor", { name: "冲突写" })).rejects.toBeInstanceOf(UserVersionConflictError);
    expect(getUserById("usr_editor")!.name).toBe(beforeName);
  });

  it("updateUserPersisted 不传 version 的旧对象默认按 1 处理", async () => {
    const legacy = getUserById("usr_editor")!;
    expect(legacy.version).toBeUndefined();
    const updated = await updateUserPersisted(legacy, (draft) => {
      draft.name = "legacy 兼容";
    });
    expect(updated.version).toBe(2);
    expect(mocks.persistUser).toHaveBeenCalledWith(expect.objectContaining({ name: "legacy 兼容", version: 2 }), { expectedVersion: 1 });
  });

  it("setUserRole 与 setUserStatus 在 DB 失败时保留原角色/状态", async () => {
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(setUserRole("editor@knowledgeai.dev", "admin")).rejects.toThrow("db down");
    expect(findUserByEmail("editor@knowledgeai.dev")!.role).toBe("editor");

    expect(await setUserRole("editor@knowledgeai.dev", "admin")).toBe(true);
    expect(findUserByEmail("editor@knowledgeai.dev")!.role).toBe("admin");
    expect(await setUserRole("editor@knowledgeai.dev", "admin")).toBe(false);
    expect(await setUserRole("missing@example.test", "admin")).toBe(false);

    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(setUserStatus("usr_viewer", "banned")).rejects.toThrow("db down");
    expect(getUserById("usr_viewer")!.status).toBe("active");
    expect((await setUserStatus("usr_viewer", "banned"))?.status).toBe("banned");
    expect(await setUserStatus("usr_missing", "banned")).toBeNull();
  });

  it("删除与并发更新共用用户写锁：删除后排队中的更新抛冲突且不会复活用户", async () => {
    const user = getUserById("usr_editor")!;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let firstReachedDb!: () => void;
    const firstInDb = new Promise<void>((resolve) => {
      firstReachedDb = resolve;
    });
    mocks.persistUser.mockImplementationOnce(async () => {
      firstReachedDb();
      await gate;
    });

    const first = updateUserPersisted(user, (draft) => {
      draft.name = "第一个";
    });
    await firstInDb;

    const deletion = deleteUser("usr_editor");
    const second = updateUserPersisted(user, (draft) => {
      draft.name = "排队更新";
    });
    releaseGate();

    const results = await Promise.allSettled([first, deletion, second]);
    expect(results[0]!.status).toBe("fulfilled");
    expect(results[1]!).toMatchObject({ status: "fulfilled", value: true });
    expect(results[2]!.status).toBe("rejected");
    expect((results[2] as PromiseRejectedResult).reason).toBeInstanceOf(UserVersionConflictError);
    expect(getUserById("usr_editor")).toBeNull();
    expect(findUserByEmail("editor@knowledgeai.dev")).toBeNull();
    expect(await deleteUser("usr_editor")).toBe(false);
  });
});

describe("verifyCredentials lastLoginAt 有限重试", () => {
  it("前两次写失败第三次成功：登录正常返回", async () => {
    mocks.touchUserLastLogin
      .mockRejectedValueOnce(new Error("blip1"))
      .mockRejectedValueOnce(new Error("blip2"))
      .mockResolvedValueOnce(undefined);
    const u = await verifyCredentials("editor@knowledgeai.dev", DEMO_PASSWORD);
    expect(u).not.toBeNull();
    expect(mocks.touchUserLastLogin).toHaveBeenCalledTimes(3);
    expect(u!.lastLoginAt).not.toBeNull();
    expect(mocks.persistUser).not.toHaveBeenCalled();
  });

  it("lastLoginAt 连续三次失败仅记日志不阻断登录（文档化 RPO≠0）", async () => {
    mocks.touchUserLastLogin.mockRejectedValue(new Error("pg down"));
    const u = await verifyCredentials("editor@knowledgeai.dev", DEMO_PASSWORD);
    expect(u).not.toBeNull();
    expect(mocks.touchUserLastLogin).toHaveBeenCalledTimes(3);
  });

  it("lastLoginAt 一次成功只写一次", async () => {
    await verifyCredentials("editor@knowledgeai.dev", DEMO_PASSWORD);
    expect(mocks.touchUserLastLogin).toHaveBeenCalledTimes(1);
  });
});

describe("password-reset DB-first 与原子单次消费", () => {
  it("issuePasswordReset 写库失败抛错且不改变内存旧令牌", async () => {
    const firstToken = await issuePasswordReset("editor@knowledgeai.dev");
    expect(firstToken).not.toBeNull();
    const hashBefore = getUserById("usr_editor")!.passwordResetTokenHash;

    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(issuePasswordReset("editor@knowledgeai.dev")).rejects.toThrow("db down");
    expect(getUserById("usr_editor")!.passwordResetTokenHash).toBe(hashBefore);
    expect(await issuePasswordReset("missing@example.test")).toBeNull();
  });

  it("resetPassword DB 故障返回失败但令牌不烧毁、会话不撤销，重试成功后才撤会话", async () => {
    const token = (await issuePasswordReset("editor@knowledgeai.dev"))!;
    await addSession("usr_editor", clientInfoFromRequest(new Request("http://localhost")));
    const sessionsBefore = getSecurity("usr_editor").sessions.length;
    expect(sessionsBefore).toBeGreaterThan(0);

    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(resetPassword(token, "brandnewpass123")).rejects.toThrow("db down");
    expect("error" in consumePasswordReset(token)).toBe(false);
    expect(getSecurity("usr_editor").sessions.length).toBe(sessionsBefore);

    const retry = await resetPassword(token, "brandnewpass123");
    expect(retry).toMatchObject({ ok: true, userId: "usr_editor" });
    expect(await verifyCredentials("editor@knowledgeai.dev", "brandnewpass123")).not.toBeNull();
    expect("error" in consumePasswordReset(token)).toBe(true);
  });

  it("resetPassword 遇 UserVersionConflictError 按令牌失效返回且不撤会话", async () => {
    const token = (await issuePasswordReset("editor@knowledgeai.dev"))!;
    mocks.persistUser.mockRejectedValueOnce(new UserVersionConflictError("usr_editor"));
    const res = await resetPassword(token, "brandnewpass123");
    expect(res).toEqual({ error: RESET_ERROR_INVALID });
    expect("error" in consumePasswordReset(token)).toBe(false);
  });

  it("resetPassword 在 hash 期间令牌过期：草稿校验失败不写库不改内存", async () => {
    const token = (await issuePasswordReset("editor@knowledgeai.dev"))!;
    const baseNow = Date.now();
    let offset = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => baseNow + offset);

    const pending = resetPassword(token, "brandnewpass123");
    offset = 31 * 60_000; // 首个同步校验已过，PBKDF2 哈希期间推进到过期之后
    const res = await pending;
    spy.mockRestore();
    expect(res).toEqual({ error: "重置链接已失效，请重新申请" });
    expect("error" in consumePasswordReset(token)).toBe(false);
  });

  it("resetPassword 输入过短密码不消费令牌", async () => {
    const token = (await issuePasswordReset("editor@knowledgeai.dev"))!;
    expect(await resetPassword(token, "short")).toEqual({ error: "新密码至少 8 位" });
    expect("error" in consumePasswordReset(token)).toBe(false);
    expect(await resetPassword("no-dot-token", "brandnewpass123")).toEqual({ error: RESET_ERROR_INVALID });
  });
});

describe("email-verify DB-first 与原子单次消费", () => {
  it("issueEmailVerification 写库失败抛错且不改内存", async () => {
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(issueEmailVerification("editor@knowledgeai.dev")).rejects.toThrow("db down");
    expect(getUserById("usr_editor")!.verificationTokenHash).toBeUndefined();
    expect(await issueEmailVerification("missing@example.test")).toBeNull();
  });

  it("verifyEmail DB 故障不消费令牌，重试成功", async () => {
    const token = (await issueEmailVerification("editor@knowledgeai.dev"))!;
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(verifyEmail(token)).rejects.toThrow("db down");
    expect("error" in consumeEmailVerification(token)).toBe(false);

    expect(await verifyEmail(token)).toMatchObject({ ok: true, email: "editor@knowledgeai.dev" });
    expect(await issueEmailVerification("editor@knowledgeai.dev")).toBeNull(); // 已验证后不再签发
  });

  it("verifyEmail 遇冲突与草稿期过期返回业务错误", async () => {
    const token = (await issueEmailVerification("editor@knowledgeai.dev"))!;
    mocks.persistUser.mockRejectedValueOnce(new UserVersionConflictError("usr_editor"));
    expect(await verifyEmail(token)).toEqual({ error: VERIFY_ERROR_INVALID });

    const token2 = (await issueEmailVerification("editor@knowledgeai.dev"))!;
    const baseNow = Date.now();
    let offset = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => baseNow + offset);
    const pending = verifyEmail(token2);
    offset = 25 * 60 * 60_000;
    const res = await pending;
    spy.mockRestore();
    expect(res).toEqual({ error: "验证链接已失效，请重新发送" });
  });

  it("verifyEmail 对无分隔符/不存在用户/无令牌的输入返回 invalid", async () => {
    expect(await verifyEmail("badformat")).toEqual({ error: VERIFY_ERROR_INVALID });
    expect(await verifyEmail("usr_missing.secret")).toEqual({ error: VERIFY_ERROR_INVALID });
  });
});

describe("OAuth 绑定/解绑 DB-first", () => {
  it("linkOauthToUser 在 DB 失败时不改内存、不先改后写", async () => {
    const u = getUserById("usr_editor")!;
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(linkOauthToUser(u, googleProfile)).rejects.toThrow("db down");
    expect(getUserById("usr_editor")!.oauthLinks?.google).toBeUndefined();

    const ok = await linkOauthToUser(u, googleProfile);
    expect("user" in ok && ok.user.oauthLinks?.google).toBe("g-sub-123");
  });

  it("unlinkOauthProvider 在 DB 失败时保留绑定", async () => {
    await linkOauthToUser(getUserById("usr_editor")!, googleProfile);
    const staleSnapshot = getUserById("usr_editor")!;
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(unlinkOauthProvider(staleSnapshot, "google")).rejects.toThrow("db down");
    expect(getUserById("usr_editor")!.oauthLinks?.google).toBe("g-sub-123");

    const ok = await unlinkOauthProvider(staleSnapshot, "google");
    expect("user" in ok && ok.user.oauthLinks?.google).toBeUndefined();
  });

  it("upsertOauthUser 邮箱匹配自动绑定时 DB 失败抛错、内存不变", async () => {
    mocks.persistUser.mockRejectedValueOnce(new Error("db down"));
    await expect(upsertOauthUser(googleProfile)).rejects.toThrow("db down");
    expect(findUserByEmail("editor@knowledgeai.dev")!.oauthLinks?.google).toBeUndefined();

    const ok = await upsertOauthUser(googleProfile);
    expect("user" in ok && !ok.created && ok.user.oauthLinks?.google).toBe("g-sub-123");
  });

  it("传入已删除用户的旧引用返回用户不存在", async () => {
    const ghost = { ...getUserById("usr_editor")!, id: "usr_ghost" };
    expect(await linkOauthToUser(ghost, googleProfile)).toEqual({ error: "用户不存在" });
    expect(await unlinkOauthProvider(ghost, "google")).toEqual({ error: "用户不存在" });
  });
});
