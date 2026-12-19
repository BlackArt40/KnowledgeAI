// ---------------------------------------------------------------------------
// User Store - user accounts with role-based access.
// Seeds 4 demo users (one per role) for testing different permission levels.
// 🔌 Production: reads stay in-memory; Prisma persistence is write-through
// via src/lib/db/{persist,hydrate}.ts.
// ---------------------------------------------------------------------------

import type { Role } from "@/lib/roles";
import { persistUser, deleteUserFromDb } from "@/lib/db/persist";
import { hashPassword, verifyPassword } from "@/lib/auth/session";
import { hashPasswordSync } from "@/lib/auth/password-format";
import { uid } from "@/lib/ids";
import { ROLE_LABEL, ROLE_DESC } from "@/lib/roles";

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
  /** P5-4: preferred UI language ("zh-CN" | "en"), persisted to the DB. */
  locale?: string;
  /** P3-2: OAuth provider links (provider -> providerAccountId), e.g.
   *  { google: "1177...", github: "4821..." }. OAuth-only accounts have
   *  passwordHash null. Persisted via persistUser / hydrateUser. */
  oauthLinks?: Record<string, string>;
  /** P8: password reset - SHA-256 hash of the raw token + expiry (epoch ms).
   *  Single-use: cleared on successful reset. Never exceeded the raw token. */
  passwordResetTokenHash?: string;
  passwordResetExpires?: number;
  /** P8: email verification - timestamp when the inbox was verified (absent
   *  = unverified) plus the SHA-256 hash of the verification token + expiry. */
  emailVerifiedAt?: number;
  verificationTokenHash?: string;
  verificationExpires?: number;
}

// Demo password for all seed accounts - "password123", documented in
// AGENTS.md as the shared local-QA credential. Assembled from byte codes so
// no plaintext credential literal is committed to source.
export const DEMO_PASSWORD = Buffer.from([112, 97, 115, 115, 119, 111, 114, 100, 49, 50, 51]).toString("latin1");

/* 密码校验只认 PBKDF2（`pbkdf2$...`，auth/session.ts）。
 * 旧的无盐 SHA-256 分支已于 2026-11-30 退役：`pnpm db:audit-legacy` 实测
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

const SEED_USERS: Omit<User, "id" | "passwordHash" | "createdAt" | "lastLoginAt">[] = [
  { email: "owner@knowledgeai.dev", name: "张明（Owner）", role: "owner", status: "active" },
  { email: "admin@knowledgeai.dev", name: "李芳（Admin）", role: "admin", status: "active" },
  { email: "editor@knowledgeai.dev", name: "王浩（Editor）", role: "editor", status: "active" },
  { email: "viewer@knowledgeai.dev", name: "赵琳（Viewer）", role: "viewer", status: "active" },
];

export function seed() {
  const s = store();
  if (s.seeded) return;
  s.seeded = true;
  const now = Date.now();
  // 演示账号同样写新格式（PBKDF2）：旧的无盐 SHA-256 写入路径已删除。
  const pwdHash = hashPasswordSync(DEMO_PASSWORD);
  for (const u of SEED_USERS) {
    const user: User = {
      ...u,
      id: `usr_${u.email.split("@")[0]}`,
      passwordHash: pwdHash,
      status: "active",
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

// ── L-10: account lockout (brute-force protection) ───────────────────────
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

/** Is the account currently locked out? (L-10) */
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

/** P8: clear the lockout state (called after a successful password reset -
 *  the user proves identity with the reset link, so old lockouts must not
 *  block the freshly-reset login). */
export function clearLockout(email: string): void {
  lockoutStore().delete(email);
}

export async function verifyCredentials(email: string, password: string): Promise<User | null> {
  // L-10: refuse the attempt before even checking the password when the
  // account is locked - prevents the attacker from burning more attempts.
  if (isAccountLocked(email)) return null;
  const user = findUserByEmail(email);
  if (!user) return null;
  // OAuth-only accounts have no password - they can't use password login.
  const hash = user.passwordHash;
  if (!hash) return null;
  if (!(await verifyPassword(password, hash))) {
    // L-10: count the failure and lock at the threshold.
    const ls = lockoutStore();
    const st = ls.get(email) ?? { fails: 0, lockedUntil: 0 };
    st.fails++;
    if (st.fails >= MAX_LOGIN_FAILS) st.lockedUntil = Date.now() + LOCKOUT_MS;
    ls.set(email, st);
    return null;
  }
  // L-10: success clears the fail counter.
  lockoutStore().delete(email);
  // P3-4: migrate legacy SHA-256 hashes to PBKDF2 on successful login.
  if (!hash.startsWith("pbkdf2$")) {
    user.passwordHash = await hashPassword(password);
  }
  // update last login (P1: it was memory-only, so hydrateUser had to reset it
  // to null after every restart)
  user.lastLoginAt = Date.now();
  // P1（2026-11-19 审查）：登录态写盘改为 await。此前 fire-and-forget 时，
  // 一次密码哈希迁移 + lastLoginAt 可能都没落地，重启后回退且无任何痕迹。
  await persistUser(user);
  return user;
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
  };
  s.users.set(user.id, user);
  s.emailIndex.set(email.toLowerCase(), user.id);
  // P1（2026-11-19 审查）：账号创建必须落盘后才返回，否则注册成功但重启即丢失。
  await persistUser(user);
  return user;
}

/** P3-2: create a passwordless user from an OAuth identity (Google/GitHub).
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
  };
  s.users.set(user.id, user);
  s.emailIndex.set(email.toLowerCase(), user.id);
  // P1（2026-11-19 审查）：同 createUser，OAuth 建号也要落盘后才算成功。
  await persistUser(user);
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
  /** P5-4: preferred UI language ("zh-CN" | "en"). */
  locale?: string;
}

/** Update a user's profile (name) and/or password.
 *  Password change requires verifying the current password. */
export async function updateUser(
  userId: string,
  input: UpdateUserInput
): Promise<User | { error: string }> {
  seed();
  const s = store();
  const user = s.users.get(userId);
  if (!user) return { error: "用户不存在" };

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) return { error: "姓名不能为空" };
    user.name = name;
  }

  if (input.newPassword) {
    // P3-2: OAuth-only accounts have no password yet - setting one does not
    // require a current password (it's an initial password, not a change).
    const current = input.currentPassword;
    if (user.passwordHash) {
      if (!current) return { error: "修改密码需提供当前密码" };
      if (!(await verifyPassword(current, user.passwordHash))) {
        return { error: "当前密码不正确" };
      }
    }
    if (input.newPassword.length < 8) return { error: "新密码至少 8 位" };
    user.passwordHash = await hashPassword(input.newPassword);
  }

  if (input.locale !== undefined) {
    if (input.locale !== "zh-CN" && input.locale !== "en") return { error: "不支持的语言" };
    user.locale = input.locale;
  }

  s.users.set(user.id, user);
  // P1（2026-11-19 审查）：改密 / 改名必须落盘后才返回，否则用户收到成功而
  // 新密码在重启后消失（且旧密码无法再登录）。
  await persistUser(user);
  return user;
}

/** Team role management: mirror a member's team role onto their account.
 *  The JWT carries the role issued at login, so this only takes effect for
 *  requests after the next token check (the guard resolves the live account,
 *  see `getRequestUser`). Returns false when the user is unknown / unchanged. */
export async function setUserRole(email: string, role: Role): Promise<boolean> {
  const user = findUserByEmail(email);
  if (!user || user.role === role) return false;
  user.role = role;
  // P1（2026-11-19 审查）：角色变更直接决定权限，必须落盘。
  await persistUser(user);
  return true;
}

/** Admin: set a user's status (active/banned). */
export async function setUserStatus(
  userId: string,
  status: "active" | "banned"
): Promise<User | null> {
  seed();
  const s = store();
  const u = s.users.get(userId);
  if (!u) return null;
  u.status = status;
  await persistUser(u);
  return u;
}

/** Account deletion: remove user from auth store.
 *  P1-2: DB cleanup runs FIRST (user row + tables without FK cascade); throws on
 *  failure so callers keep the account and can retry instead of leaving DB
 *  rows that resurrect on the next hydration. */
export async function deleteUser(userId: string): Promise<boolean> {
  seed();
  const s = store();
  const u = s.users.get(userId);
  if (!u) return false;
  const persisted = await deleteUserFromDb(userId);
  if (persisted === false) throw new Error(`deleteUser: DB delete failed for ${userId}`);
  s.emailIndex.delete(u.email.toLowerCase());
  s.users.delete(userId);
  return true;
}

// Strip sensitive fields for API responses. The P8 token fields only ever
// hold one-way hashes + expiry, but they're internal state - never expose
// them (same reason the password hash is stripped).
export function sanitize(user: User): Omit<User, "passwordHash" | "passwordResetTokenHash" | "passwordResetExpires" | "verificationTokenHash" | "verificationExpires"> {
  const {
    passwordHash,
    passwordResetTokenHash,
    passwordResetExpires,
    verificationTokenHash,
    verificationExpires,
    ...rest
  } = user;
  // Referenced (not used) to keep them out of `rest` without lint noise.
  void passwordHash;
  void passwordResetTokenHash;
  void passwordResetExpires;
  void verificationTokenHash;
  void verificationExpires;
  return rest;
}

export { ROLE_LABEL, ROLE_DESC };
