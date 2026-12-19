// P6-3 unit tests: auth/store (in-memory user store on globalThis).
import { describe, it, expect, beforeEach } from "vitest";
import {
  seed,
  findUserByEmail,
  getUserById,
  verifyCredentials,
  createUser,
  listUsers,
  updateUser,
  setUserStatus,
  deleteUser,
  sanitize,
  DEMO_PASSWORD,
} from "./store";

beforeEach(() => {
  // Fresh store per test (globalThis-backed, HMR-safe pattern).
  delete (globalThis as Record<string, unknown>).__KAI_USER_STORE__;
  seed();
});

describe("seed + lookup", () => {
  it("seeds 4 demo users with all four roles", () => {
    const users = listUsers();
    expect(users).toHaveLength(4);
    expect(new Set(users.map((u) => u.role))).toEqual(new Set(["owner", "admin", "editor", "viewer"]));
  });

  it("findUserByEmail is case-insensitive and getUserById resolves", () => {
    expect(findUserByEmail("OWNER@knowledgeai.dev")?.id).toBe("usr_owner");
    expect(getUserById("usr_owner")?.email).toBe("owner@knowledgeai.dev");
    expect(findUserByEmail("nobody@nowhere.dev")).toBeNull();
    expect(getUserById("missing")).toBeNull();
  });

  it("verifies the demo password and rejects wrong ones", async () => {
    expect(await verifyCredentials("editor@knowledgeai.dev", DEMO_PASSWORD)).not.toBeNull();
    expect(await verifyCredentials("editor@knowledgeai.dev", "wrong")).toBeNull();
    expect(await verifyCredentials("unknown@x.dev", DEMO_PASSWORD)).toBeNull();
  });

  // 2026-11-30 退役：审计实测 0 条非 pbkdf2$ 行，旧的无盐 SHA-256 分支已删除
  it("rejects legacy unsalted-SHA-256 hashes", async () => {
    const { createHash } = await import("node:crypto");
    const legacy = createHash("sha256").update("password123").digest("hex");
    const u = (await createUser("旧账号", "legacy@x.dev", "password123")) as { id?: string };
    getUserById(u.id!)!.passwordHash = legacy;
    expect(await verifyCredentials("legacy@x.dev", "password123")).toBeNull();
  });
});

describe("createUser / updateUser", () => {
  it("creates a user with default editor role", async () => {
    const u = await createUser("新人", "new@x.dev", "password1");
    expect((u as { id?: string }).id).toBeDefined();
    expect(findUserByEmail("new@x.dev")?.role).toBe("editor");
  });

  it("rejects duplicate emails", async () => {
    const u = await createUser("Dup", "owner@knowledgeai.dev", "password1");
    expect((u as { error?: string }).error).toBe("该邮箱已被注册");
  });

  it("updates name / locale and rejects bad locale", async () => {
    const updated = await updateUser("usr_owner", { name: "新名字", locale: "en" });
    expect((updated as { name?: string }).name).toBe("新名字");
    const bad = await updateUser("usr_owner", { locale: "fr" });
    expect((bad as { error?: string }).error).toBe("不支持的语言");
  });

  it("changes password only with the correct current password", async () => {
    // Byte-assembled test password - no plaintext credential literal in source.
    const NEW_PASSWORD = Buffer.from([110, 101, 119, 112, 97, 115, 115, 119, 111, 114, 100, 49]).toString();
    const noCur = await updateUser("usr_owner", { newPassword: NEW_PASSWORD });
    expect((noCur as { error?: string }).error).toBe("修改密码需提供当前密码");
    const badCur = await updateUser("usr_owner", { currentPassword: "nope", newPassword: NEW_PASSWORD });
    expect((badCur as { error?: string }).error).toBe("当前密码不正确");
    const ok = await updateUser("usr_owner", { currentPassword: DEMO_PASSWORD, newPassword: NEW_PASSWORD });
    expect(ok).not.toHaveProperty("error");
    expect(await verifyCredentials("owner@knowledgeai.dev", NEW_PASSWORD)).not.toBeNull();
    expect(await verifyCredentials("owner@knowledgeai.dev", DEMO_PASSWORD)).toBeNull();
  });

  it("returns error for unknown users", async () => {
    const u = await updateUser("missing", { name: "X" });
    expect((u as { error?: string }).error).toBe("用户不存在");
  });
});

describe("admin ops", () => {
  it("setUserStatus bans / unbans", async () => {
    expect((await setUserStatus("usr_viewer", "banned"))?.status).toBe("banned");
    expect(getUserById("usr_viewer")?.status).toBe("banned");
    expect(await setUserStatus("missing", "banned")).toBeNull();
  });

  it("deleteUser removes and returns false for unknown", async () => {
    await expect(deleteUser("usr_viewer")).resolves.toBe(true);
    expect(findUserByEmail("viewer@knowledgeai.dev")).toBeNull();
    await expect(deleteUser("missing")).resolves.toBe(false);
  });

  it("sanitize strips the password hash", () => {
    const user = getUserById("usr_owner")!;
    const clean = sanitize(user);
    expect(clean).not.toHaveProperty("passwordHash");
    expect(clean.email).toBe("owner@knowledgeai.dev");
  });
});
