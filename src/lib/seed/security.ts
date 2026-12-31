// Security store default state (bootstrap not demo-only: new users in DB mode
// also start from this blank state until their first persisted row).
import type { SecurityState } from "@/lib/security/types";

export type SecurityUserState = SecurityState & { seeded: boolean; authVersion?: number; version?: number };

export function blankTwoFactor(): SecurityState["twoFactor"] {
  return {
    enabled: false, method: null, secret: null, backupCodes: [], backupCodesRemaining: 0,
    enrolledAt: null, pendingSecret: null, pendingBackupCodes: [], lastUsedStep: null,
  };
}

export function createInitialSecurityState(): SecurityUserState {
  return {
    twoFactor: blankTwoFactor(),
    sessions: [],
    loginHistory: [],
    privacy: { analytics: true, crashReports: true, trainingOptIn: false, dataRetentionDays: 90 },
    seeded: false,
    authVersion: 2,
  };
}

/** Legacy-compatible seed helper: initializes blank state for a user (idempotent). */
export function seedSecurityState(st: SecurityUserState): void {
  if (st.seeded) return;
  st.seeded = true;
  st.twoFactor = blankTwoFactor();
}
