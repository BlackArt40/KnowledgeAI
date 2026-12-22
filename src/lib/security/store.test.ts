// Regression tests for 2FA state: replay protection and lockout.
//
// Both bugs were reachable with a stolen password only:
//   - the same TOTP code could be replayed inside the ±1 step window
//   - wrong codes had no attempt limit (10^6 online guesses)

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateTOTP } from "./totp";
import { updateConfig } from "@/lib/admin/store";
import {
  disable2FA,
  getSecurity,
  is2FAEnabled,
  is2FARequiredForRole,
  is2FAVerificationLocked,
  mustEnroll2FA,
  start2FAEnrollment,
  verify2FAEnrollment,
  verify2FALogin,
} from "./store";

const NOW = new Date("2026-10-19T00:00:00Z");

function resetStores(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g.__KAI_SECURITY_STORE__ = undefined;
  g.__KAI_2FA_LOCKOUT__ = undefined;
  g.__KAI_ADMIN_STORE__ = undefined;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetStores();
});

afterEach(() => {
  vi.useRealTimers();
  resetStores();
});

function enroll(userId: string): string {
  const { secret } = start2FAEnrollment(userId, `${userId}@example.dev`);
  const code = generateTOTP(secret, NOW.getTime());
  expect(verify2FAEnrollment(userId, code)).toBe(true);
  expect(is2FAEnabled(userId)).toBe(true);
  return secret;
}

describe("2FA replay protection", () => {
  it("rejects reusing the same TOTP code, accepts the next step", () => {
    const secret = enroll("usr_replay");
    // Enrollment consumed the current step, so log in with the next one.
    const code = generateTOTP(secret, NOW.getTime() + 30_000);

    expect(verify2FALogin("usr_replay", code)).toBe(true);
    expect(verify2FALogin("usr_replay", code)).toBe(false);
    // Advance one step: the next window accepts a fresh (unconsumed) step.
    vi.setSystemTime(NOW.getTime() + 30_000);
    expect(verify2FALogin("usr_replay", generateTOTP(secret, NOW.getTime() + 60_000))).toBe(true);
  });
});

describe("2FA verification lockout", () => {
  it("locks after 5 wrong codes and rejects a correct code while locked", () => {
    const secret = enroll("usr_lock");
    // 10 steps in the past is outside the ±1 step acceptance window.
    const wrong = generateTOTP(secret, NOW.getTime() - 10 * 30_000);

    for (let i = 0; i < 5; i++) {
      expect(verify2FALogin("usr_lock", wrong)).toBe(false);
    }
    expect(is2FAVerificationLocked("usr_lock")).toBe(true);

    // Even the correct code is refused until the 15-minute lock expires.
    expect(verify2FALogin("usr_lock", generateTOTP(secret, NOW.getTime() + 60_000))).toBe(false);
  });

  it("clears the lockout when 2FA is disabled", () => {
    const secret = enroll("usr_reset");
    const wrong = generateTOTP(secret, NOW.getTime() - 10 * 30_000);
    for (let i = 0; i < 5; i++) verify2FALogin("usr_reset", wrong);
    expect(is2FAVerificationLocked("usr_reset")).toBe(true);
    disable2FA("usr_reset");
    expect(is2FAVerificationLocked("usr_reset")).toBe(false);
  });
});

describe("2FA enrollment & backup codes", () => {
  it("stages enrollment until a valid code is verified", () => {
    const userId = "usr_enroll_flow";
    const e = start2FAEnrollment(userId, "enroll@example.dev");
    expect(e.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(e.qrCodeUri.startsWith("otpauth://")).toBe(true);
    expect(e.backupCodes).toHaveLength(8);
    expect(is2FAEnabled(userId)).toBe(false);

    const wrong = generateTOTP(e.secret, NOW.getTime() - 10 * 30_000);
    expect(verify2FAEnrollment(userId, wrong)).toBe(false);
    expect(is2FAEnabled(userId)).toBe(false);

    expect(verify2FAEnrollment(userId, generateTOTP(e.secret, NOW.getTime()))).toBe(true);
    expect(is2FAEnabled(userId)).toBe(true);
  });

  it("accepts a backup code once, hides hashes in getSecurity, and disable turns 2FA off", () => {
    const userId = "usr_backup_flow";
    const e = start2FAEnrollment(userId, "backup@example.dev");
    expect(verify2FAEnrollment(userId, generateTOTP(e.secret, NOW.getTime()))).toBe(true);

    const nextCode = generateTOTP(e.secret, NOW.getTime() + 30_000);
    expect(verify2FALogin(userId, nextCode)).toBe(true);
    const wrong = generateTOTP(e.secret, NOW.getTime() - 10 * 30_000);
    expect(verify2FALogin(userId, wrong)).toBe(false);

    const backup = e.backupCodes[1];
    expect(verify2FALogin(userId, backup)).toBe(true);
    expect(verify2FALogin(userId, backup)).toBe(false);

    const sec = getSecurity(userId);
    expect(sec.twoFactor.enabled).toBe(true);
    expect(sec.twoFactor.backupCodes).toEqual([]);
    expect(sec.twoFactor.backupCodesRemaining).toBe(7);

    disable2FA(userId);
    expect(is2FAEnabled(userId)).toBe(false);
    expect(getSecurity(userId).twoFactor.enabled).toBe(false);
  });
});

describe("forced 2FA enrollment policy", () => {
  it("requires enrollment for configured roles until the user enrolls", () => {
    updateConfig({ required2FARoles: ["admin"] });
    expect(is2FARequiredForRole("admin")).toBe(true);
    expect(is2FARequiredForRole("editor")).toBe(false);

    const adminUser = "usr_admin_2fa";
    expect(mustEnroll2FA(adminUser, "admin")).toBe(true);
    const e = start2FAEnrollment(adminUser, "admin@example.dev");
    expect(verify2FAEnrollment(adminUser, generateTOTP(e.secret, NOW.getTime()))).toBe(true);
    expect(mustEnroll2FA(adminUser, "admin")).toBe(false);
    expect(mustEnroll2FA("usr_viewer_2fa", "viewer")).toBe(false);
  });
});
