// ---------------------------------------------------------------------------
// User Store - user accounts with role-based access.
// Seeds 4 demo users (one per role) for testing different permission levels.
// 🔌 Production: reads stay in-memory; Prisma persistence is write-through
// via src/lib/db/{persist,hydrate}.ts.
// ---------------------------------------------------------------------------

import type { Role } from "@/lib/roles";
import { persistUser, deleteUserFromDb, touchUserLastLogin, UserVersionConflictError } from "@/lib/db/persist";
import { hashPassword, verifyPassword } from "@/lib/auth/session";
import { DEMO_USERS } from "@/lib/seed/users";
import { isDbEnabled } from "@/lib/db/prisma";
import { hashPasswordSync } from "@/lib/auth/password-format";
import { uid } from "@/lib/ids";
import { ROLE_LABEL, ROLE_DESC } from "@/lib/roles";
import { log } from "@/lib/observability/log";

export interface User {
  id: string;
  email: string;
  name: string;
  passwordHash: string | null;
  role: Role;
  /** 套餐属于工作区（Workspace.plan）：读取一律走 `workspace/store.ts:
   *  effectiveWorkspacePlan()` / `resolveWorkspace()`。用户级 plan 列已于
   *  2026-11-30 随 migration `20261130120000_drop_user_plan` 删除。 */
  status: "active" | "banned";
  createdAt: number;
  lastLoginAt: number | null;
  /** DB 乐观并发版本号（默认 1，可选以兼容内存测试构造对象）。 */
  version?: number;
  /** Preferred UI language ("zh-CN" | "en"), persisted to the DB. */
  locale?: string;
  /** OAuth provider links (provider -> providerAccountId), e.g.
   *  { google: "1177...", github: "4821..." }. OAuth-only accounts have
   *  passwordHash null. Persisted via persistUser / hydrateUser. */
  oauthLinks?: Record<string, string>;
  /** Password reset - SHA-256 hash of the raw token + expiry (epoch ms).
   *  Single-use: cleared on successful reset. Never exceeded the raw token. */
  passwordResetTokenHash?: string;
  passwordResetExpires?: number;
  /** Email verification - timestamp when the inbox was verified (absent
   *  = unverified) plus the SHA-256 hash of the verification token + expiry. */
  emailVerifiedAt?: number;
  verificationTokenHash?: string;
  verificationExpires?: number;
}

// Demo password lives with the seed data in src/lib/seed/users.ts; re-exported
// here for existing callers/tests.
import { DEMO_PASSWORD } from "@/lib/seed/users";
export { DEMO_PASSWORD };

/* 密码校验只认 PBKDF2（`pbkdf2$...`，auth/session.ts）。
 * 旧的无盐 SHA-256 分支已于 2026-11-30 退役：2026-12-01 一次性旧行审计实测
 * User.passwordHash 非 pbkdf2$ 的行数为 0，且 seed 与演示账号早已改写 PBKDF2。 */

import { createEmptyAuthStore } from "@/lib/db/store-factories";

type Store = { users: Map<string, User>; emailIndex: Map<string, string>; seeded: boolean };
const g = globalThis as unknown as { __KAI_USER_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_USER_STORE__) {
    g.__KAI_USER_STORE__ = createEmptyAuthStore();
  }
  return g.__KAI_USER_STORE__;
}

/** Seed data lives in src/lib/seed/users.ts; applied only in demo mode. */
export function seed() {
  const s = store();
  if (s.seeded || isDbEnabled()) return;
  s.seeded = true;
  const now = Date.now();
  // 演示账号同样写新格式（PBKDF2）：旧的无盐 SHA-256 写入路径已删除。
  const pwdHash = hashPasswordSync(DEMO_PASSWORD);
  for (const u of DEMO_USERS) {
    const user: User = {
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      passwordHash: pwdHash,
      status: u.status,
      createdAt: now - 30 * 86400000,
      lastLoginAt: null,
    };
    s.users.set(user.id, user);
    s.emailIndex.set(user.email.toLowerCase(), user.id);
  }
}

export function findUserByEmail(email: string): User | null {
  seed();
  const id = store().emailIndex.get(email.toLowerCase());
  return id ? store().users.get(id) ?? null : null;
}

export function getUserById(id: string): User | null {
  seed();
  return store().users.get(id) ?? null;
}

// ── account lockout (brute-force protection) ───────────────────────
// Track failed-login attempts per user. After 5 consecutive failures the
// account is locked for 15 minutes (the lock auto-clears on a successful
// login). Lives on globalThis like every other store; multi-instance would
// need Redis but the single-instance demo benefits from the guard.

declare global {
  var __KAI_LOGIN_LOCKOUT__: Map<string, { fails: number; lockedUntil: number }> | undefined;
}

const MAX_LOGIN_FAILS = 5;
const LOCKOUT_MS = 15 * 60_000;

function lockoutStore(): Map<string, { fails: number; lockedUntil: number }> {
  if (!globalThis.__KAI_LOGIN_LOCKOUT__) globalThis.__KAI_LOGIN_LOCKOUT__ = new Map();
  return globalThis.__KAI_LOGIN_LOCKOUT__;
}

/** Is the account currently locked out?  */
export function isAccountLocked(email: string): boolean {
  const st = lockoutStore().get(email);
  if (!st) return false;
  if (st.lockedUntil > Date.now()) return true;
  if (st.lockedUntil > 0 && st.lockedUntil <= Date.now()) {
    // lock expired - reset fail counter but keep the entry
    st.fails = 0;
    st.lockedUntil = 0;
  }
  return false;
}

/** Clear the lockout state (called after a successful password reset -
 *  the user proves identity with the reset link, so old lockouts must not
 *  block the freshly-reset login). */
export function clearLockout(email: string): void {
  lockoutStore().delete(email);
}

export async function verifyCredentials(email: string, password: string): Promise<User | null> {
  // Refuse the attempt before even checking the password when the
  // account is locked - prevents the attacker from burning more attempts.
  if (isAccountLocked(email)) return null;
  const user = findUserByEmail(email);
  if (!user) return null;
  // OAuth-only accounts have no password - they can't use password login.
  const hash = user.passwordHash;
  if (!hash) return null;
  if (!(await verifyPassword(password, hash))) {
    // Count the failure and lock at the threshold.
    const ls = lockoutStore();
    const st = ls.get(email) ?? { fails: 0, lockedUntil: 0 };
    st.fails++;
    if (st.fails >= MAX_LOGIN_FAILS) st.lockedUntil = Date.now() + LOCKOUT_MS;
    ls.set(email, st);
    return null;
  }
  // Success clears the fail counter.
  lockoutStore().delete(email);
  const lastLoginAt = Date.now();
  // `lastLoginAt` 是非关键遥测字段：采用有限重试（3 次短退避）的写穿，DB 短暂故障
  // 不阻断已完成密码校验的登录；RPO≠0 边界在 ADR-0013 明确记录。仅更新这一列，
  // 不触碰 version，也不覆盖并发修改的角色/密码/令牌。
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await touchUserLastLogin(user.id, lastLoginAt);
      break;
    } catch (err) {
      if (attempt === 3) {
        log.error({ err, userId: user.id }, "[auth] lastLoginAt write-through failed after 3 attempts");
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  }
  user.lastLoginAt = lastLoginAt;
  return user;
}

async function insertUserToDb(user: User): Promise<{ error: string } | null> {
  try {
    await persistUser(user, { create: true });
    return null;
  } catch (err) {
    // Prisma 唯一约束冲突（并发重复邮箱）：映射为业务错误且不写入内存索引。
    if (err && typeof err === "object" && (err as { code?: string }).code === "P2002") {
      return { error: "该邮箱已被注册" };
    }
    throw err;
  }
}

export async function createUser(name: string, email: string, password: string, role: Role = "editor"): Promise<User | { error: string }> {
  seed();
  const s = store();
  if (s.emailIndex.has(email.toLowerCase())) {
    return { error: "该邮箱已被注册" };
  }
  const user: User = {
    id: uid("usr"),
    name,
    email,
    passwordHash: await hashPassword(password),
    role,
    status: "active",
    createdAt: Date.now(),
    lastLoginAt: null,
    version: 1,
  };
  const insertErr = await insertUserToDb(user);
  if (insertErr) return insertErr;
  if (s.emailIndex.has(email.toLowerCase())) {
    return { error: "该邮箱已被注册" };
  }
  // 账号创建必须先落盘成功再写入内存索引（ADR-0013）。
  s.users.set(user.id, user);
  s.emailIndex.set(email.toLowerCase(), user.id);
  return user;
}

/** Create a passwordless user from an OAuth identity (Google/GitHub).
 *  `passwordHash` stays null; login is only possible via the linked provider
 *  (or by setting a password later through the profile settings). */
export async function createOAuthUser(
  name: string,
  email: string,
  provider: string,
  providerUserId: string
): Promise<User | { error: string }> {
  seed();
  const s = store();
  if (s.emailIndex.has(email.toLowerCase())) {
    return { error: "该邮箱已被注册" };
  }
  const user: User = {
    id: uid("usr"),
    name,
    email,
    passwordHash: null,
    role: "editor",
    status: "active",
    createdAt: Date.now(),
    lastLoginAt: null,
    oauthLinks: { [provider]: providerUserId },
    version: 1,
  };
  const insertErr = await insertUserToDb(user);
  if (insertErr) return insertErr;
  if (s.emailIndex.has(email.toLowerCase())) {
    return { error: "该邮箱已被注册" };
  }
  s.users.set(user.id, user);
  s.emailIndex.set(email.toLowerCase(), user.id);
  return user;
}

export function listUsers(): User[] {
  seed();
  return [...store().users.values()].sort((a, b) => a.createdAt - b.createdAt);
}


export interface UpdateUserInput {
  name?: string;
  currentPassword?: string;
  newPassword?: string;
  /** Preferred UI language ("zh-CN" | "en"). */
  locale?: string;
}

/** 进程内按用户串行化写锁（模块级即可，完成即清理条目）。 */
const userWriteLocks = new Map<string, Promise<unknown>>();

/** 按用户串行化写：demo 模式下保证令牌单次消费，DB 模式下配合 OCC 避免无谓冲突。 */
async function withUserWriteLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const locks = userWriteLocks;
  const prev = locks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  locks.set(userId, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(userId) === tail) locks.delete(userId);
  }
}

/** 校验未通过时由 mutator 抛出；调用方映射为业务 `{ error }`，不写 DB 也不改内存。 */
export class UserValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserValidationError";
  }
}

/**
 * DB-first 用户更新核心：在按用户串行锁内重读最新记录并在隔离副本上执行变更，
 * 然后以 `expectedVersion` 做 DB OCC 更新；只有 DB 成功后才提交回内存 Map。
 * DB 失败或版本冲突（`UserVersionConflictError`）直接抛错，内存保持不变。
 */
export async function updateUserPersisted(
  user: User,
  mutate: (draft: User) => void | Promise<void>
): Promise<User> {
  seed();
  return withUserWriteLock(user.id, async () => {
    const s = store();
    const current = s.users.get(user.id);
    if (!current) throw new UserVersionConflictError(user.id);
    const expectedVersion = current.version ?? 1;
    const draft: User = {
      ...current,
      oauthLinks: current.oauthLinks ? { ...current.oauthLinks } : undefined,
      version: expectedVersion + 1,
    };
    await mutate(draft);
    await persistUser(draft, { expectedVersion });
    s.users.set(user.id, draft);
    s.emailIndex.set(draft.email.toLowerCase(), user.id);
    return draft;
  });
}

/** Update a user's profile (name) and/or password.
 *  Password change requires verifying the current password. */
export async function updateUser(
  userId: string,
  input: UpdateUserInput
): Promise<User | { error: string }> {
  const user = getUserById(userId);
  if (!user) return { error: "用户不存在" };
  try {
    return await updateUserPersisted(user, async (draft) => {
      if (input.name !== undefined) {
        const name = input.name.trim();
        if (!name) throw new UserValidationError("姓名不能为空");
        draft.name = name;
      }

      if (input.newPassword) {
        // OAuth-only accounts have no password yet - setting one does not
        // require a current password (it's an initial password, not a change).
        const current = input.currentPassword;
        if (draft.passwordHash) {
          if (!current) throw new UserValidationError("修改密码需提供当前密码");
          if (!(await verifyPassword(current, draft.passwordHash))) {
            throw new UserValidationError("当前密码不正确");
          }
        }
        if (input.newPassword.length < 8) throw new UserValidationError("新密码至少 8 位");
        draft.passwordHash = await hashPassword(input.newPassword);
      }

      if (input.locale !== undefined) {
        if (input.locale !== "zh-CN" && input.locale !== "en") throw new UserValidationError("不支持的语言");
        draft.locale = input.locale;
      }
    });
  } catch (err) {
    if (err instanceof UserValidationError) return { error: err.message };
    throw err;
  }
}

/** Team role management: mirror a member's team role onto their account.
 *  The JWT carries the role issued at login, so this only takes effect for
 *  requests after the next token check (the guard resolves the live account,
 *  see `getRequestUser`). Returns false when the user is unknown / unchanged. */
export async function setUserRole(email: string, role: Role): Promise<boolean> {
  const user = findUserByEmail(email);
  if (!user || user.role === role) return false;
  await updateUserPersisted(user, (draft) => {
    draft.role = role;
  });
  return true;
}

/** Admin: set a user's status (active/banned). */
export async function setUserStatus(
  userId: string,
  status: "active" | "banned"
): Promise<User | null> {
  const user = getUserById(userId);
  if (!user) return null;
  return updateUserPersisted(user, (draft) => {
    draft.status = status;
  });
}

/** Account deletion: remove user from auth store.
 *  DB cleanup runs FIRST (user row + tables without FK cascade); throws on
 *  failure so callers keep the account and can retry instead of leaving DB
 *  rows that resurrect on the next hydration. */
export async function deleteUser(userId: string): Promise<boolean> {
  seed();
  return withUserWriteLock(userId, async () => {
    const s = store();
    const u = s.users.get(userId);
    if (!u) return false;
    const persisted = await deleteUserFromDb(userId);
    if (persisted === false) throw new Error(`deleteUser: DB delete failed for ${userId}`);
    s.emailIndex.delete(u.email.toLowerCase());
    s.users.delete(userId);
    // Cascade WorkspaceMember rows already deleted by FK in DB; clean memory mirror.
    const { purgeUserFromWorkspaceMembersLocal } = await import("@/lib/workspace/store");
    purgeUserFromWorkspaceMembersLocal(userId);
    return true;
  });
}

// Strip sensitive fields for API responses. The token fields only ever
// hold one-way hashes + expiry, but they're internal state - never expose
// them (same reason the password hash is stripped).
export function sanitize(user: User): Omit<User, "passwordHash" | "passwordResetTokenHash" | "passwordResetExpires" | "verificationTokenHash" | "verificationExpires" | "version"> {
  const {
    passwordHash,
    passwordResetTokenHash,
    passwordResetExpires,
    verificationTokenHash,
    verificationExpires,
    version,
    ...rest
  } = user;
  // Referenced (not used) to keep them out of `rest` without lint noise.
  void passwordHash;
  void passwordResetTokenHash;
  void passwordResetExpires;
  void verificationTokenHash;
  void verificationExpires;
  void version;
  return rest;
}

export { ROLE_LABEL, ROLE_DESC };
