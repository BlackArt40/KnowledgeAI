// 设置 → 安全 Tab 的交互逻辑（P1-5：从 SecurityTab.vue 拆出的 composable）。
import { ref } from "vue";
import { useTranslation } from "i18next-vue";
import { oauthSignIn } from "@kai/shared/auth/oauth-signin";
import { formatRelative } from "@kai/shared/format";
import { ApiError, request } from "@/api/client";
import { revokeAllSessions, revokeSession, twofa } from "@/api/security";

export function useSecurityTab(emit: {
  refresh: () => void;
  updateOauthLinks: (links: Record<string, string>) => void;
}) {
  const { t } = useTranslation();
  const twoFactorRequired = false;

  const enrollOpen = ref(false);
  const enrollData = ref<{ secret: string; qrCodeDataUrl: string; backupCodes: string[] } | null>(null);
  const enrollCode = ref("");
  const enrollBusy = ref(false);
  const enrollError = ref<string | null>(null);
  const copied = ref(false);
  const disableOpen = ref(false);
  const disableCode = ref("");
  const disableBusy = ref(false);
  const disableError = ref<string | null>(null);

  async function startEnroll() {
    enrollError.value = null;
    enrollData.value = null;
    enrollCode.value = "";
    enrollOpen.value = true;
    try {
      const d = await twofa("enroll");
      if (!d?.secret) {
        enrollError.value = t("page.settings.couldNotStartEnrollment");
        return;
      }
      enrollData.value = { secret: d.secret, qrCodeDataUrl: d.qrCodeDataUrl ?? "", backupCodes: d.backupCodes ?? [] };
    } catch {
      enrollError.value = t("page.settings.networkErrorPleaseRetry");
    }
  }

  async function confirmEnroll() {
    enrollError.value = null;
    if (!/^\d{6}$/.test(enrollCode.value.trim())) {
      enrollError.value = t("page.settings.enterThe6DigitCode");
      return;
    }
    enrollBusy.value = true;
    try {
      const d = await twofa("verify", enrollCode.value.trim());
      if (!d) {
        enrollError.value = t("page.settings.incorrectCode");
        return;
      }
      enrollOpen.value = false;
      emit.refresh();
    } catch (e) {
      enrollError.value = e instanceof ApiError && e.message ? e.message : t("page.settings.networkErrorPleaseRetry");
    } finally {
      enrollBusy.value = false;
    }
  }

  async function confirmDisable() {
    disableError.value = null;
    if (!disableCode.value.trim()) {
      disableError.value = t("page.settings.enterTheVerificationCode");
      return;
    }
    disableBusy.value = true;
    try {
      const d = await twofa("disable", disableCode.value.trim());
      if (!d) {
        disableError.value = t("page.settings.incorrectCode");
        return;
      }
      disableOpen.value = false;
      disableCode.value = "";
      emit.refresh();
    } catch (e) {
      disableError.value = e instanceof ApiError && e.message ? e.message : t("page.settings.networkErrorPleaseRetry");
    } finally {
      disableBusy.value = false;
    }
  }

  async function copyBackupCodes() {
    if (!enrollData.value) return;
    await navigator.clipboard?.writeText(enrollData.value.backupCodes.join("\n"));
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  }

  const OAUTH_PROVIDERS = ["google", "github"] as const;
  const OAUTH_LABEL: Record<string, string> = { google: "Google", github: "GitHub" };
  const unbindProvider = ref<string | null>(null);
  const unbindBusy = ref(false);
  const unbindError = ref<string | null>(null);

  function apiDelOauthLink(provider: string): Promise<{ oauthLinks?: Record<string, string> }> {
    return request<{ oauthLinks?: Record<string, string> }>(`/api/auth/oauth/link?provider=${provider}`, { method: "DELETE" });
  }

  async function confirmUnbind() {
    if (!unbindProvider.value) return;
    unbindBusy.value = true;
    unbindError.value = null;
    try {
      const d = await apiDelOauthLink(unbindProvider.value);
      emit.updateOauthLinks(d.oauthLinks ?? {});
      unbindProvider.value = null;
    } catch (e) {
      unbindError.value = e instanceof ApiError && e.message ? e.message : t("page.settings.operationFailedPleaseTryAgain");
    } finally {
      unbindBusy.value = false;
    }
  }

  async function doRevokeSession(id: string) {
    try { await revokeSession(id); } catch { /* ignore */ }
    emit.refresh();
  }
  async function doRevokeAll() {
    try { await revokeAllSessions(); } catch { /* ignore */ }
    emit.refresh();
  }

  return {
    t, formatRelative, oauthSignIn, twoFactorRequired,
    enrollOpen, enrollData, enrollCode, enrollBusy, enrollError, copied,
    disableOpen, disableCode, disableBusy, disableError,
    startEnroll, confirmEnroll, confirmDisable, copyBackupCodes,
    OAUTH_PROVIDERS, OAUTH_LABEL, unbindProvider, unbindBusy, unbindError,
    confirmUnbind, doRevokeSession, doRevokeAll,
  };
}
