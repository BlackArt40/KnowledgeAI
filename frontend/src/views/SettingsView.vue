<script setup lang="ts">
// 设置页（V2）：5 个 tab 与 URL
// ?tab= 双向同步（全局搜索深链接契约）。
// security：2FA（enroll/verify/disable 真流程）+ OAuth 绑定 + 会话 + 登录历史
// profile：资料/密码/语言/通知偏好
// privacy：隐私开关 + 数据保留期 + 导出 + 删除账号（DELETE 确认）
// models：模型配置（ModelSettings）｜ appearance：主题（ThemeSettings）
import { computed, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { useTranslation } from "i18next-vue";
import { fetchCurrentUser } from "@/api/auth";
import { ApiError, errorMessage, request } from "@/api/client";
import { getI18nInstance } from "@kai/shared/i18n/translate";
import { applyLocale, type Locale } from "@/lib/infra/i18n";
import { currentPlan } from "@/lib/domain/workspace-store";
import { planLabelKey } from "@/lib/domain/plan";
import {
  deleteAccount, fetchSecurity,
  type SecurityState,
} from "@/api/security";
import {
  fetchNotifPrefs, patchNotifPref, type NotifPrefs,
} from "@/api/notifications";
import ModelSettings from "@/components/ModelSettings.vue";
import ThemeSettings from "@/components/ThemeSettings.vue";
import DeleteAccountDialog from "./settings/DeleteAccountDialog.vue";
import PrivacyTab from "./settings/PrivacyTab.vue";
import ProfileTab from "./settings/ProfileTab.vue";
import SecurityTab from "./settings/SecurityTab.vue";

const { t } = useTranslation();
const i18n = getI18nInstance();
const route = useRoute();

const TABS = ["security", "profile", "privacy", "models", "appearance"] as const;
type Tab = (typeof TABS)[number];

const tab = ref<Tab>(TABS.includes((route.query.tab as Tab)) ? (route.query.tab as Tab) : "security");

function setTab(v: string | number | boolean) {
  tab.value = (TABS.includes(v as Tab) ? v : "security") as Tab;
  const url = new URL(window.location.href);
  url.searchParams.set("tab", String(tab.value));
  window.history.replaceState(null, "", url.toString());
}

// ── security state ────────────────────────────────────────────────────────
const data = ref<SecurityState | null>(null);
const loading = ref(true);
const me = ref<{ id: string; name: string; email: string; role: string; plan: string; oauthLinks?: Record<string, string> } | null>(null);
const oauthLinks = ref<Record<string, string>>({});

async function refresh() {
  try {
    const d = await fetchSecurity();
    if (d) data.value = d;
  } catch {
    /* leave null → load error state */
  }
  loading.value = false;
}

async function refreshUser() {
  const u = await fetchCurrentUser().catch(() => null);
  if (u) {
    me.value = u as typeof me.value;
    // 姓名输入框初值跟随当前账号（此前仅在保存后回填，进页面永远是空的）
    if (!profileName.value) profileName.value = u.name ?? "";
    oauthLinks.value = (u as { oauthLinks?: Record<string, string> }).oauthLinks ?? {};
  }
}

onMounted(() => {
  void refresh();
  void refreshUser();
  void refreshNotifPrefs();
});

// ── profile ──────────────────────────────────────────────────────────────
const profileName = ref("");
const curPwd = ref("");
const newPwd = ref("");
const confirmPwd = ref("");
const profileMsg = ref<{ ok: boolean; text: string } | null>(null);
const savingProfile = ref(false);
const locale = computed(() => i18n.language === "en" ? "en" : "zh-CN");

async function saveProfile() {
  if (!me.value) return;
  profileMsg.value = null;
  if (newPwd.value && newPwd.value !== confirmPwd.value) {
    profileMsg.value = { ok: false, text: t("page.settings.theTwoNewPasswordsDoNot") };
    return;
  }
  savingProfile.value = true;
  try {
    const d = await request<{ user?: { name: string }; token?: string; error?: string }>("/api/auth/me", {
      method: "PATCH",
      body: {
        name: profileName.value,
        currentPassword: curPwd.value || undefined,
        newPassword: newPwd.value || undefined,
      },
    });
    if (d && (d as { user?: { name: string } }).user) {
      me.value = { ...me.value, name: d.user!.name };
      profileName.value = d.user!.name;
      curPwd.value = "";
      newPwd.value = "";
      confirmPwd.value = "";
      profileMsg.value = { ok: true, text: t("page.settings.saved") };
    } else {
      profileMsg.value = { ok: false, text: (d as { error?: string })?.error || t("page.settings.saveFailed") };
    }
  } catch (e) {
    profileMsg.value = { ok: false, text: e instanceof ApiError && e.message ? e.message : t("page.settings.networkErrorPleaseRetry") };
  } finally {
    savingProfile.value = false;
  }
}

async function setLocale(v: string) {
  const next: Locale = v === "en" ? "en" : "zh-CN";
  // 单源实现：localStorage + cookie + <html lang> 三写（@/lib/infra/i18n）。
  applyLocale(next);
  try {
    await request("/api/auth/me", { method: "PATCH", body: { locale: next } });
  } catch {
    /* 本地偏好已生效；服务端同步失败不阻塞 UI */
  }
}

// ── 通知偏好 ─────────────────────────────────────────────────────────────
const notifPrefs = ref<NotifPrefs | null>(null);
const savingNotif = ref<string | null>(null);
/** 写操作失败提示（P1-4：通知偏好保存失败不再静默，回滚乐观值） */
const actionError = ref<string | null>(null);

async function refreshNotifPrefs() {
  notifPrefs.value = await fetchNotifPrefs().catch(() => null);
}

async function toggleNotif(key: keyof NotifPrefs, val: boolean) {
  if (!notifPrefs.value) return;
  const prev = notifPrefs.value[key];
  notifPrefs.value = { ...notifPrefs.value, [key]: val };
  savingNotif.value = key;
  actionError.value = null;
  try {
    await patchNotifPref(key, val);
  } catch (e) {
    notifPrefs.value = { ...notifPrefs.value, [key]: prev };
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
  savingNotif.value = null;
}

const NOTIF_ITEMS = computed(() => [
  { k: "emailDigest" as const, label: t("page.settings.weeklyUsageDigestEmail"), desc: t("page.settings.receiveLastWeeksUsageStatsEvery") },
  { k: "kbReady" as const, label: t("page.settings.kbProcessingDoneNotifications"), desc: t("page.settings.emailWhenDocumentVectorizationCompletes") },
  { k: "agentDone" as const, label: t("page.settings.agentReportDoneNotifications"), desc: t("page.settings.notifyWhenAResearchReportIs") },
  { k: "securityAlert" as const, label: t("page.settings.securityAlerts"), desc: t("page.settings.notifyImmediatelyOnUnusualLoginsOr") },
  { k: "teamActivity" as const, label: t("page.settings.teamActivity"), desc: t("page.settings.notifyMeAboutMembershipPermissionAnd") },
]);

// ── 删除账号 ─────────────────────────────────────────────────────────────
const deleting = ref(false);
const deleteConfirm = ref("");
const deleteDialogOpen = ref(false);

function openDeleteDialog() {
  deleteConfirm.value = "";
  deleteDialogOpen.value = true;
}

async function doDeleteAccount() {
  deleting.value = true;
  try {
    await deleteAccount();
    window.location.replace("/login");
  } catch (e) {
    profileMsg.value = { ok: false, text: e instanceof ApiError && e.message ? e.message : t("page.settings.networkErrorPleaseRetry") };
    deleting.value = false;
  }
}

// 套餐读后端当前工作区套餐（与侧栏/工作台同源）
const planLabel = computed(() => {
  const key = planLabelKey(currentPlan.value);
  return key ? t(key) : currentPlan.value || "—";
});
</script>

<template>
  <div class="wrap">
    <div>
      <h1>{{ t("page.settings.settings") }}</h1>
      <p class="sub">
        {{ t("page.settings.accountSecurityPreferencesAndData") }}
      </p>
    </div>

    <p
      v-if="actionError"
      class="action-error"
      role="alert"
    >
      {{ actionError }}
    </p>

    <div
      v-if="loading"
      class="sk"
      style="height: 320px"
    />
    <div
      v-else-if="!data"
      class="load-err"
    >
      <p>{{ t("page.settings.networkErrorPleaseRetry") }}</p>
      <el-button @click="() => { loading = true; void refresh(); }">
        {{ t("common.retry") }}
      </el-button>
    </div>

    <el-tabs
      v-else
      v-model="tab"
      class="tabs"
      @tab-change="setTab"
    >
      <!-- ── Security ─────────────────────────────────────────────────── -->
      <el-tab-pane name="security">
        <template #label>
          {{ t("page.settings.security") }}
        </template>
        <SecurityTab
          :data="data"
          :oauth-links="oauthLinks"
          @refresh="refresh"
          @update:oauth-links="oauthLinks = $event"
        />
      </el-tab-pane>

      <!-- ── Profile ──────────────────────────────────────────────────── -->
      <el-tab-pane name="profile">
        <template #label>
          {{ t("page.settings.profile") }}
        </template>
        <ProfileTab
          v-model:profile-name="profileName"
          v-model:cur-pwd="curPwd"
          v-model:new-pwd="newPwd"
          v-model:confirm-pwd="confirmPwd"
          :me="me"
          :plan-label="planLabel"
          :locale="locale"
          :profile-msg="profileMsg"
          :saving-profile="savingProfile"
          :notif-items="NOTIF_ITEMS"
          :notif-prefs="notifPrefs"
          :saving-notif="savingNotif"
          @save="saveProfile"
          @set-locale="(v: string | number | boolean) => setLocale(String(v))"
          @toggle-notif="(k: string, v: boolean) => toggleNotif(k as keyof NotifPrefs, v)"
        />
      </el-tab-pane>

      <!-- ── Privacy ──────────────────────────────────────────────────── -->
      <el-tab-pane name="privacy">
        <template #label>
          {{ t("page.settings.privacy") }}
        </template>
        <PrivacyTab
          :privacy="data.privacy"
          @changed="refresh"
          @delete="openDeleteDialog"
        />
      </el-tab-pane>

      <!-- ── Models ───────────────────────────────────────────────────── -->
      <el-tab-pane name="models">
        <template #label>
          {{ t("page.settings.aiModels") }}
        </template>
        <ModelSettings />
      </el-tab-pane>

      <!-- ── Appearance ───────────────────────────────────────────────── -->
      <el-tab-pane name="appearance">
        <template #label>
          {{ t("page.settings.appearance") }}
        </template>
        <ThemeSettings />
      </el-tab-pane>
    </el-tabs>

    <DeleteAccountDialog
      v-model="deleteDialogOpen"
      v-model:confirm="deleteConfirm"
      :deleting="deleting"
      @confirm="doDeleteAccount"
    />
  </div>
</template>

<style scoped src="./settings.css"></style>
