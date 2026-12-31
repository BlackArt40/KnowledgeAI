// ---------------------------------------------------------------------------
// Persistence - DB layer for User identity rows and UserSecurity state.
//
// `persistUser` is a DB-first writer: DB errors propagate to the caller (never
// swallowed) and updates use optimistic concurrency control on `User.version`.
// `persistSecurityState` is also DB-first with `UserSecurity.version` OCC:
// DB errors propagate to the caller (never swallowed) and callers update
// memory only after this resolves (see ADR-0013 §4.2).
// ---------------------------------------------------------------------------


import type { Prisma, Role, UserStatus } from "@prisma/client";
import { getDb, isDbEnabled } from "../prisma";
import { encryptToString } from "@/lib/crypto";
import { log } from "@/lib/observability/log";

/** `updateMany` matched 0 rows: row missing or `version` advanced concurrently. */
export class UserVersionConflictError extends Error {
  readonly userId: string;
  constructor(userId: string) {
    super(`[db] user version conflict: ${userId}`);
    this.name = "UserVersionConflictError";
    this.userId = userId;
  }
}

interface UserPersistInput {
  id: string;
  email: string;
  name: string;
  passwordHash: string | null;
  role: string;
  status: string;
  createdAt: number;
  lastLoginAt: number | null;
  /** UI language preference. */
  locale?: string;
  /** OAuth provider links (provider -> providerAccountId). */
  oauthLinks?: Record<string, string>;
  /** Password reset token hash + expiry (epoch ms). */
  passwordResetTokenHash?: string;
  passwordResetExpires?: number;
  /** Email verification state. */
  emailVerifiedAt?: number;
  verificationTokenHash?: string;
  verificationExpires?: number;
}

/**
 * Insert (`{ create: true }`) or OCC-update (`{ expectedVersion }`) a User row.
 * Throws on any DB failure (including when DB is enabled but client is null)
 * and on version conflict (`count !== 1`); callers must update memory only
 * after this resolves.
 */
export async function persistUser(user: UserPersistInput, mode: { create: true } | { expectedVersion: number }): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) throw new Error(`[db] persistUser: DB enabled but client unavailable (${user.id})`);
  const data = {
    email: user.email,
    name: user.name,
    passwordHash: user.passwordHash,
    role: user.role.toUpperCase() as Role,
    status: user.status.toUpperCase() as UserStatus,
    lastLoginAt: user.lastLoginAt ? new Date(user.lastLoginAt) : null,
    locale: user.locale ?? "zh-CN",
    // OAuth links: JSONB column; null keeps rows backwards compatible.
    // Prisma 7 类型层拒绝 Json? 裸 null，保留原运行时 SQL NULL 写入值。
    oauthLinks: (user.oauthLinks ?? null) as Prisma.InputJsonValue,
    // Only the token HASH is persisted; null after use/expiry.
    passwordResetTokenHash: user.passwordResetTokenHash ?? null,
    passwordResetExpires: user.passwordResetExpires
      ? new Date(user.passwordResetExpires)
      : null,
    emailVerifiedAt: user.emailVerifiedAt ? new Date(user.emailVerifiedAt) : null,
    verificationTokenHash: user.verificationTokenHash ?? null,
    verificationExpires: user.verificationExpires ? new Date(user.verificationExpires) : null,
  };
  if ("create" in mode) {
    await db.user.create({ data: { id: user.id, ...data, version: 1 } });
    return;
  }
  const res = await db.user.updateMany({
    where: { id: user.id, version: mode.expectedVersion },
    data: { ...data, version: mode.expectedVersion + 1 },
  });
  if (res.count !== 1) throw new UserVersionConflictError(user.id);
}

/**
 * Non-critical login telemetry write (`lastLoginAt`). Updates ONLY that column
 * (not `version`) so a stale snapshot never clobbers concurrent role/password/
 * token writes. Throws on DB failure; caller retries with bounded backoff.
 */
export async function touchUserLastLogin(userId: string, lastLoginAt: number): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) throw new Error(`[db] touchUserLastLogin: DB enabled but client unavailable (${userId})`);
  await db.user.updateMany({
    where: { id: userId },
    data: { lastLoginAt: new Date(lastLoginAt) },
  });
}

// ── Security state (2FA / sessions / login history / privacy) ─────────────
// The security store used to be memory-only, which silently disabled 2FA for
// every user after a restart. One row per user; JSON columns mirror the store
// shape and the TOTP secrets are encrypted at rest with AUTH_SECRET.


export async function persistSecurityState(
  userId: string,
  state: {
    twoFactor: {
      enabled: boolean;
      method: string | null;
      secret: string | null;
      backupCodes: string[];
      enrolledAt: number | null;
      pendingSecret: string | null;
      pendingBackupCodes: string[];
      lastUsedStep?: number | null;
    };
    sessions: unknown[];
    loginHistory: unknown[];
    privacy: unknown;
  },
  mode: { expectedVersion: number }
): Promise<void> {
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) throw new Error(`[db] persistSecurityState: DB enabled but client unavailable (${userId})`);
  const twoFactor = {
    ...state.twoFactor,
    // Never store a TOTP secret in plaintext. Legacy/plaintext rows still
    // load (decryptFromString passes non-encrypted values through).
    secret: state.twoFactor.secret ? encryptToString(state.twoFactor.secret) : null,
    pendingSecret: state.twoFactor.pendingSecret ? encryptToString(state.twoFactor.pendingSecret) : null,
  };
  const data = {
    twoFactor: twoFactor as Prisma.InputJsonValue,
    sessions: state.sessions as Prisma.InputJsonValue,
    loginHistory: state.loginHistory as Prisma.InputJsonValue,
    privacy: state.privacy as Prisma.InputJsonValue,
    updatedAt: new Date(),
  };
  if (mode.expectedVersion === 0) {
    try {
      await db.userSecurity.create({ data: { userId, ...data, version: 1 } });
    } catch (err) {
      if (err && typeof err === "object" && (err as { code?: string }).code === "P2002") {
        throw new UserVersionConflictError(userId);
      }
      throw err;
    }
    return;
  }
  const res = await db.userSecurity.updateMany({
    where: { userId, version: mode.expectedVersion },
    data: { ...data, version: mode.expectedVersion + 1 },
  });
  if (res.count !== 1) throw new UserVersionConflictError(userId);
}

/** Delete a user's security row (account deletion / GDPR erasure). */

export async function deleteSecurityStateFromDb(userId: string): Promise<boolean> {
  if (!isDbEnabled()) return true;
  const db = await getDb();
  if (!db) return true;
  try {
    await db.userSecurity.deleteMany({ where: { userId } });
    return true;
  } catch (err) {
    log.error({ err }, "[db] deleteSecurityStateFromDb error");
    return false;
  }
}

/** Delete a user row (account deletion).
 *
 *  Tables with a real FK to User are removed by the DB cascade; the tables
 *  below only store a plain `userId` column, so they would otherwise become
 *  orphaned rows (and retain PII / tokens) after the user is gone. */
