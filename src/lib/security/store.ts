import type { SecurityState, TwoFactor, PrivacySettings, Session } from "./types";
import type { ClientInfo } from "./ua";
import { generateSecret, generateOTPAuthURI, generateBackupCodes, hashBackupCode, verifyTOTPWithStep, verifyBackupCode } from "./totp";
import { persistSecurityState, deleteSecurityStateFromDb } from "@/lib/db/persist";
import { revokeJti } from "@/lib/jti-blacklist";
import { getConfig } from "@/lib/config/store";
import { uid } from "@/lib/ids";
import { log } from "@/lib/observability/log";
import { createEmptySecurityStore } from "@/lib/db/store-factories";
import { seedSecurityState, createInitialSecurityState, blankTwoFactor } from "@/lib/seed/security";
import { upgradeLegacyStores } from "@/lib/legacy/upgrade-legacy-stores";

type UserState = SecurityState & { seeded: boolean; authVersion?: number; version?: number };

interface Store {
  byUser: Map<string, UserState>;
}

const g = globalThis as unknown as { __KAI_SECURITY_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_SECURITY_STORE__) g.__KAI_SECURITY_STORE__ = createEmptySecurityStore();
  upgradeLegacyStores();
  return g.__KAI_SECURITY_STORE__!;
}

function blank(): UserState {
  return createInitialSecurityState();
}

// ── DB-first per-user write serialization ────────────────────────────────
// Module-local promise chain (not a globalThis slot), cleaned up on settle.
const securityWriteLocks = new Map<string, Promise<unknown>>();

async function withSecurityWriteLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const locks = securityWriteLocks;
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

function cloneUserState(st: UserState): UserState {
  return {
    ...st,
    twoFactor: {
      ...st.twoFactor,
      backupCodes: [...st.twoFactor.backupCodes],
      pendingBackupCodes: [...st.twoFactor.pendingBackupCodes],
    },
    sessions: st.sessions.map((s) => ({ ...s })),
    loginHistory: st.loginHistory.map((e) => ({ ...e })),
    privacy: { ...st.privacy },
  };
}

interface SecurityMutation<T> {
  result: T;
  /** False = NO-OP: skip DB write, version bump and memory replacement. */
  persist?: boolean;
  /** Side effects run ONLY after DB write succeeded and memory committed. */
  afterCommit?: () => void;
}

/**
 * DB-first security update: inside the per-user lock, clone the latest committed
 * state, run `mutate`, persist with OCC (`expectedVersion`), and only then swap
 * the committed Map entry and bump `version`. DB failure / OCC conflict throws
 * and leaves memory and version untouched.
 */
async function updateSecurityPersisted<T>(
  userId: string,
  mutate: (draft: UserState, current: UserState) => SecurityMutation<T>
): Promise<T> {
  return withSecurityWriteLock(userId, async () => {
    seed(userId);
    const current = stateFor(userId);
    const draft = cloneUserState(current);
    const outcome = mutate(draft, current);
    if (outcome.persist === false) return outcome.result;
    await persistSecurityState(
      userId,
      {
        twoFactor: draft.twoFactor,
        sessions: draft.sessions,
        loginHistory: draft.loginHistory,
        privacy: draft.privacy,
      },
      { expectedVersion: current.version ?? 0 }
    );
    draft.version = (current.version ?? 0) + 1;
    store().byUser.set(userId, draft);
    outcome.afterCommit?.();
    return outcome.result;
  });
}

// ── 2FA verification lockout ─────────────────────────────────────────────
// A stolen password must not allow unlimited TOTP guessing (10^6 space). After
// 5 consecutive wrong codes the user is locked for 15 minutes. In-memory is
// sufficient for the single-instance deployment; multi-instance would need
// Redis like the password lockout in auth/store.ts.
declare global {
  var __KAI_2FA_LOCKOUT__: Map<string, { fails: number; lockedUntil: number }> | undefined;
}

const MAX_2FA_FAILS = 5;
const TWO_FA_LOCKOUT_MS = 15 * 60_000;

function twoFaLockout(): Map<string, { fails: number; lockedUntil: number }> {
  if (!globalThis.__KAI_2FA_LOCKOUT__) globalThis.__KAI_2FA_LOCKOUT__ = new Map();
  return globalThis.__KAI_2FA_LOCKOUT__;
}

/** Is 2FA verification (login / disable / enrollment) locked for this user? */
export function is2FAVerificationLocked(userId: string): boolean {
  const st = twoFaLockout().get(userId);
  if (!st) return false;
  if (st.lockedUntil > Date.now()) return true;
  if (st.lockedUntil > 0) {
    st.fails = 0;
    st.lockedUntil = 0;
  }
  return false;
}

function note2FAFailure(userId: string): void {
  const ls = twoFaLockout();
  const st = ls.get(userId) ?? { fails: 0, lockedUntil: 0 };
  st.fails++;
  if (st.fails >= MAX_2FA_FAILS) st.lockedUntil = Date.now() + TWO_FA_LOCKOUT_MS;
  ls.set(userId, st);
}

function clear2FAFailures(userId: string): void {
  twoFaLockout().delete(userId);
}

/** Load a persisted security row into the in-memory store (hydrate). */
export function hydrateSecurityState(userId: string, state: SecurityState, version = 1): void {
  store().byUser.set(userId, {
    twoFactor: {
      ...state.twoFactor,
      backupCodesRemaining: state.twoFactor.backupCodes.length,
    },
    sessions: state.sessions,
    loginHistory: state.loginHistory,
    privacy: state.privacy,
    // seeded=true prevents seed() from wiping the hydrated 2FA state.
    seeded: true,
    authVersion: 2,
    version,
  });
}

function stateFor(userId: string): UserState {
  const s = store();
  let st = s.byUser.get(userId);
  if (!st) {
    st = blank();
    s.byUser.set(userId, st);
  }
  return st;
}

function seed(userId: string) {
  seedSecurityState(stateFor(userId));
}

function snapshot(st: UserState): SecurityState {
  // Sanitize for API responses: never leak hashed backup codes (committed or
  // pending). Expose only the remaining count so the UI can show "N 枚恢复码
  // 剩余" without revealing the hashes (which must never be displayed as if
  // they were usable codes). backupCodesRemaining is derived from
  // backupCodes.length so it can never drift from reality.
  // lastUsedStep is internal replay-protection state - keep it out of the API.
  const twoFactor = { ...st.twoFactor, lastUsedStep: undefined };
  return {
    twoFactor: {
      ...twoFactor,
      backupCodes: [],
      backupCodesRemaining: st.twoFactor.backupCodes.length,
      pendingBackupCodes: [],
    },
    sessions: st.sessions,
    loginHistory: st.loginHistory,
    privacy: st.privacy,
  };
}

export function getSecurity(userId: string): SecurityState {
  seed(userId);
  return snapshot(stateFor(userId));
}

// ── Real login tracking ───────────────────────────────────────────────────

/** Append a real login event to the user's history. */
export async function recordLogin(
  userId: string,
  info: { device: string; ip: string; location: string; success: boolean }
): Promise<void> {
  await updateSecurityPersisted(userId, (draft) => {
    draft.loginHistory.unshift({
      id: uid("log"),
      device: info.device,
      ip: info.ip,
      location: info.location,
      success: info.success,
      ts: Date.now(),
    });
    if (draft.loginHistory.length > 50) draft.loginHistory.length = 50;
    return { result: undefined };
  });
}

/** Register the current login as an active session (others become non-current). */
export async function addSession(userId: string, info: ClientInfo): Promise<Session[]> {
  return updateSecurityPersisted(userId, (draft) => {
    draft.sessions.forEach((s) => (s.current = false));
    draft.sessions.unshift({
      id: uid("ses"),
      device: info.device,
      browser: info.browser,
      ip: info.ip,
      location: info.location,
      current: true,
      lastActive: Date.now(),
    });
    return { result: draft.sessions };
  });
}

/** Ensure the current session is represented (e.g. after a server restart
 *  cleared in-memory state). Only creates a session + history entry if no
 *  current session exists yet. */
export async function ensureCurrentSession(userId: string, info: ClientInfo): Promise<void> {
  await updateSecurityPersisted(userId, (draft) => {
    if (draft.sessions.some((s) => s.current)) return { result: undefined, persist: false };
    draft.sessions.unshift({
      id: uid("ses"),
      device: info.device,
      browser: info.browser,
      ip: info.ip,
      location: info.location,
      current: true,
      lastActive: Date.now(),
    });
    draft.loginHistory.unshift({
      id: uid("log"),
      device: info.device,
      ip: info.ip,
      location: info.location,
      success: true,
      ts: Date.now(),
    });
    if (draft.loginHistory.length > 50) draft.loginHistory.length = 50;
    return { result: undefined };
  });
}

/** Start 2FA enrollment: generate TOTP secret + backup codes.
 *  Returns the secret + QR code URI for the user to scan.
 *  2FA is NOT enabled until verify2FAEnrollment() is called with a valid code. */
export async function start2FAEnrollment(userId: string, email: string): Promise<{
  secret: string;
  qrCodeUri: string;
  backupCodes: string[];
}> {
  return updateSecurityPersisted(userId, (draft) => {
    const secret = generateSecret();
    const qrCodeUri = generateOTPAuthURI(secret, email);
    const backupCodes = generateBackupCodes();
    draft.twoFactor.pendingSecret = secret;
    draft.twoFactor.method = "app";
    // Stage the hashed backup codes apart from `backupCodes`: they must not take
    // effect until enrollment is verified. Keeping `backupCodes` empty until then
    // means a snapshot (and backupCodesRemaining) correctly reports zero while
    // 2FA is still disabled, avoiding an inconsistent "enabled:false but 8 codes
    // remaining" state if the user abandons enrollment mid-flow.
    draft.twoFactor.pendingBackupCodes = backupCodes.map(hashBackupCode);
    // Persist the pending secret so an interrupted enrollment survives a restart.
    return { result: { secret, qrCodeUri, backupCodes } };
  });
}

/** Verify the TOTP code during enrollment and activate 2FA. */
export async function verify2FAEnrollment(userId: string, code: string): Promise<boolean> {
  return updateSecurityPersisted(userId, (draft) => {
    if (is2FAVerificationLocked(userId)) return { result: false, persist: false };
    const secret = draft.twoFactor.pendingSecret;
    if (!secret) return { result: false, persist: false };
    const totp = verifyTOTPWithStep(secret, code);
    if (!totp.valid || totp.step === null) {
      note2FAFailure(userId);
      return { result: false, persist: false };
    }
    draft.twoFactor.enabled = true;
    draft.twoFactor.secret = secret;
    draft.twoFactor.pendingSecret = null;
    // Commit the staged backup codes now that enrollment is confirmed.
    draft.twoFactor.backupCodes = draft.twoFactor.pendingBackupCodes;
    draft.twoFactor.pendingBackupCodes = [];
    draft.twoFactor.enrolledAt = Date.now();
    draft.twoFactor.lastUsedStep = totp.step;
    return { result: true, afterCommit: () => clear2FAFailures(userId) };
  });
}

/** Verify a TOTP code or backup code for login (when 2FA is enabled).
 *  Replay check / backup-code consumption run inside the per-user lock, so two
 *  concurrent logins with the same code have exactly one winner. */
export async function verify2FALogin(userId: string, code: string): Promise<boolean> {
  return updateSecurityPersisted(userId, (draft) => {
    if (is2FAVerificationLocked(userId)) return { result: false, persist: false };
    if (!draft.twoFactor.enabled) return { result: false, persist: false };
    // Try TOTP code first. Reject a step that was already consumed: the ±1 step
    // tolerance otherwise makes the same 6-digit code reusable for ~90 seconds.
    if (draft.twoFactor.secret) {
      const totp = verifyTOTPWithStep(draft.twoFactor.secret, code);
      if (totp.valid && totp.step !== null) {
        if (draft.twoFactor.lastUsedStep != null && totp.step <= draft.twoFactor.lastUsedStep) {
          note2FAFailure(userId);
          return { result: false, persist: false };
        }
        draft.twoFactor.lastUsedStep = totp.step;
        return { result: true, afterCommit: () => clear2FAFailures(userId) };
      }
    }
    // Try backup code (one-time use: consumed + auto-invalidated on success)
    const { valid, remaining } = verifyBackupCode(code, draft.twoFactor.backupCodes);
    if (valid) {
      draft.twoFactor.backupCodes = remaining;
      // backupCodesRemaining is a derived value: snapshot()/exportData() recompute
      // it from backupCodes.length, so it need not be maintained here.
      return { result: true, afterCommit: () => clear2FAFailures(userId) };
    }
    note2FAFailure(userId);
    return { result: false, persist: false };
  });
}

/** Check if a user has 2FA enabled. */
export function is2FAEnabled(userId: string): boolean {
  seed(userId);
  return stateFor(userId).twoFactor.enabled;
}

/** Whether 2FA is administratively required for a given role. */
export function is2FARequiredForRole(role: string): boolean {
  try {
    return getConfig().required2FARoles.includes(role);
  } catch (err) {
    // Fail CLOSED: an unreadable admin config must not silently weaken the
    // 2FA policy - treat the role as requiring 2FA and surface the problem.
    log.warn({ err }, "[security] 2FA required-roles config read failed - treating as required");
    return true;
  }
}

/** Whether a user must enroll in 2FA: their role requires it but they haven't
 *  enabled it yet. Used by the login flow to force enrollment. */
export function mustEnroll2FA(userId: string, role: string): boolean {
  return is2FARequiredForRole(role) && !is2FAEnabled(userId);
}

export async function disable2FA(userId: string): Promise<TwoFactor> {
  return updateSecurityPersisted(userId, (draft) => {
    draft.twoFactor = blankTwoFactor();
    return { result: draft.twoFactor, afterCommit: () => clear2FAFailures(userId) };
  });
}

export async function revokeSession(userId: string, id: string): Promise<Session[]> {
  return updateSecurityPersisted(userId, (draft, current) => {
    const removed = current.sessions.find((x) => x.id === id);
    if (!removed) return { result: current.sessions, persist: false };
    draft.sessions = draft.sessions.filter((x) => x.id !== id);
    // Blacklist the JTI only AFTER DB commit: a failed DB write must not
    // blacklist a token for a session still active in the database.
    return { result: draft.sessions, afterCommit: () => revokeJti(removed.id) };
  });
}

export async function revokeAllSessions(userId: string): Promise<Session[]> {
  return updateSecurityPersisted(userId, (draft, current) => {
    const removed = current.sessions.filter((x) => !x.current);
    if (removed.length === 0) return { result: current.sessions, persist: false };
    draft.sessions = draft.sessions.filter((x) => x.current);
    return {
      result: draft.sessions,
      afterCommit: () => {
        for (const s of removed) revokeJti(s.id);
      },
    };
  });
}

export async function updatePrivacy(userId: string, patch: Partial<PrivacySettings>): Promise<PrivacySettings> {
  return updateSecurityPersisted(userId, (draft) => {
    draft.privacy = { ...draft.privacy, ...patch };
    return { result: draft.privacy };
  });
}

/** Remove login history entries older than `cutoff`. Returns count removed. */
async function trimLoginHistory(userId: string, cutoff: number): Promise<number> {
  return updateSecurityPersisted(userId, (draft) => {
    const before = draft.loginHistory.length;
    const next = draft.loginHistory.filter((e) => e.ts >= cutoff);
    if (next.length === before) return { result: 0, persist: false };
    draft.loginHistory = next;
    return { result: before - next.length };
  });
}

/** Run data-retention cleanup for a user: delete conversations and login
 *  history entries older than their configured `dataRetentionDays`.
 *  Returns a summary of what was cleaned. */
export async function runRetentionCleanup(userId: string): Promise<{
  retentionDays: number;
  deletedConversations: number;
  trimmedLogins: number;
}> {
  seed(userId);
  const st = stateFor(userId);
  const days = st.privacy.dataRetentionDays;
  const cutoff = Date.now() - days * 86400000;
  // 拆环：chat/store 对 security 无反向依赖但经 kb/rag 可回到 security，
  // 改为动态 import 去掉 security → chat 静态边（调用点在 async 函数内）。
  const { deleteConversationsOlderThan } = await import("@/lib/chat/store");
  const deletedConversations = await deleteConversationsOlderThan(userId, cutoff);
  const trimmedLogins = await trimLoginHistory(userId, cutoff);
  return { retentionDays: days, deletedConversations, trimmedLogins };
}

/** Delete all security data for a user (account deletion).
 *  DB row goes first; throws on failure so the caller aborts the account
 *  deletion instead of leaving security PII to resurrect after restart. */
export async function deleteSecurityData(userId: string): Promise<void> {
  await withSecurityWriteLock(userId, async () => {
    const persisted = await deleteSecurityStateFromDb(userId);
    if (persisted === false) throw new Error(`deleteSecurityData: DB delete failed for ${userId}`);
    // 先吊销该用户全部会话的 jti（拉黑进 黑名单），再删状态——否则被删
    // 账号已签发的 7 天 JWT 在 token 校验里仍然有效，会以幽灵身份继续通过鉴权
    // （自助删号 DELETE /api/auth/me 与管理端删号共用本入口）。
    const st = store().byUser.get(userId);
    if (st) for (const s of st.sessions) revokeJti(s.id);
    store().byUser.delete(userId);
    clear2FAFailures(userId);
  });
}

// GDPR: export the user's data as a JSON string
export function exportData(userId: string): string {
  seed(userId);
  const st = stateFor(userId);
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      // Mirror snapshot(): never leak hashed backup codes (committed or
      // pending), and recompute the remaining count from backupCodes.length so
      // it can't drift from the stored (possibly stale) backupCodesRemaining.
      twoFactor: {
        ...st.twoFactor,
        backupCodes: [],
        backupCodesRemaining: st.twoFactor.backupCodes.length,
        pendingBackupCodes: [],
      },
      sessions: st.sessions,
      loginHistory: st.loginHistory,
      privacy: st.privacy,
      note: "演示数据导出。生产环境将聚合用户全部数据（知识库、会话、账单等）。",
    },
    null, 2
  );
}
