<script setup lang="ts">
import { WarningFilled, CopyDocument, Check } from "@element-plus/icons-vue";
import type { SecurityState } from "@/api/security";
import { useSecurityTab } from "./useSecurityTab";

defineProps<{
  data: SecurityState;
  oauthLinks: Record<string, string>;
}>();
const emit = defineEmits<{
  refresh: [];
  "update:oauthLinks": [Record<string, string>];
}>();

const {
  t, formatRelative, oauthSignIn, twoFactorRequired,
  enrollOpen, enrollData, enrollCode, enrollBusy, enrollError, copied,
  disableOpen, disableCode, disableBusy, disableError,
  startEnroll, confirmEnroll, confirmDisable, copyBackupCodes,
  OAUTH_PROVIDERS, OAUTH_LABEL, unbindProvider, unbindBusy, unbindError,
  confirmUnbind, doRevokeSession, doRevokeAll,
} = useSecurityTab({
  refresh: () => emit("refresh"),
  updateOauthLinks: (links) => emit("update:oauthLinks", links),
});
</script>

<template>
  <div class="space">
    <div class="card">
      <div class="card-head between">
        <h2>{{ t("page.settings.twoFactorAuthentication2fa") }}</h2>
        <span
          class="badge"
          :class="data.twoFactor.enabled ? 'success' : 'warn'"
        >
          {{ data.twoFactor.enabled ? t("page.settings.enabled") : t("page.settings.notEnabled") }}
        </span>
      </div>
      <div class="card-body">
        <p class="hint">
          {{ t("page.settings.withTwoFactorAuthenticationEnabled") }}
        </p>
        <template v-if="data.twoFactor.enabled">
          <p
            v-if="data.twoFactor.enrolledAt"
            class="hint"
          >
            {{ t("page.settings.bound", { time: formatRelative(data.twoFactor.enrolledAt) }) }}
          </p>
          <div class="info-box">
            <p class="hint">
              {{ t("page.settings.backupCodesRemaining", { count: data.twoFactor.backupCodesRemaining }) }}
            </p>
            <p class="hint">
              {{ t("page.settings.backupCodesAreUsedWhenYou") }}
            </p>
          </div>
          <el-button @click="() => { disableError = null; disableCode = ''; disableOpen = true; }">
            {{ t("page.settings.disable2fa") }}
          </el-button>
        </template>
        <template v-else>
          <div
            v-if="twoFactorRequired"
            class="alert-box"
          >
            {{ t("page.settings.languageChinese") }}
          </div>
          <el-button
            type="primary"
            @click="startEnroll"
          >
            {{ t("page.settings.enableTwoFactorAuthentication") }}
          </el-button>
        </template>
      </div>
    </div>

    <!-- OAuth 绑定 -->
    <div class="card">
      <div class="card-head">
        <h2>{{ t("page.settings.socialAccounts") }}</h2>
      </div>
      <div class="card-body">
        <p class="hint">
          {{ t("page.settings.linkGoogleGithubForOneClick") }}
        </p>
        <div
          v-for="p in OAUTH_PROVIDERS"
          :key="p"
          class="row-box"
        >
          <span class="row-icon">{{ OAUTH_LABEL[p].charAt(0) }}</span>
          <span class="row-main">
            <span class="row-title">{{ OAUTH_LABEL[p] }}</span>
            <span
              v-if="oauthLinks[p]"
              class="badge success"
            >{{ t("page.settings.linked") }}</span>
          </span>
          <el-button
            v-if="oauthLinks[p]"
            size="small"
            @click="unbindProvider = p"
          >
            {{ t("page.settings.unlink") }}
          </el-button>
          <el-button
            v-else
            size="small"
            @click="oauthSignIn({ provider: p, callbackUrl: '/api/auth/oauth/bridge?cb=%2Fsettings%3Ftab%3Dsecurity' })"
          >
            {{ t("page.settings.link") }}
          </el-button>
        </div>
      </div>
    </div>

    <!-- 会话 -->
    <div class="card">
      <div class="card-head between">
        <h2>{{ t("page.settings.loginDevices") }}</h2>
        <el-button
          size="small"
          text
          @click="doRevokeAll"
        >
          {{ t("page.settings.signOutOtherDevices") }}
        </el-button>
      </div>
      <div class="card-body">
        <div
          v-for="s in data.sessions"
          :key="s.id"
          class="row-box"
        >
          <span class="row-main">
            <span class="row-title">
              {{ s.device }}
              <span
                v-if="s.current"
                class="badge success"
              >{{ t("page.settings.currentDevice") }}</span>
            </span>
            <span class="row-sub">{{ s.browser }} · {{ s.ip }} · {{ s.location }} · {{ formatRelative(s.lastActive) }}</span>
          </span>
          <el-button
            v-if="!s.current"
            size="small"
            text
            type="danger"
            @click="doRevokeSession(s.id)"
          >
            {{ t("common.delete") }}
          </el-button>
        </div>
      </div>
    </div>

    <!-- 登录历史 -->
    <div class="card">
      <div class="card-head">
        <h2>{{ t("page.settings.loginHistory") }}</h2>
      </div>
      <!-- 可滚动列表需要键盘可达（axe: scrollable-region-focusable） -->
      <div
        class="card-body history kai-scroll"
        tabindex="0"
      >
        <div
          v-for="e in data.loginHistory"
          :key="e.id"
          class="history-row"
        >
          <span :class="e.success ? 'ok' : 'err'">{{ e.success ? "✓" : "!" }}</span>
          <span class="history-main">{{ e.device }} · {{ e.location }}</span>
          <span class="mono">{{ e.ip }}</span>
          <span>{{ formatRelative(e.ts) }}</span>
        </div>
      </div>
    </div>
  </div>

  <!-- 2FA enroll 对话框 -->
  <el-dialog
    v-model="enrollOpen"
    :title="t('page.settings.dataAndPrivacySettings')"
    width="420px"
    @closed="enrollError = null"
  >
    <p
      v-if="enrollError"
      class="alert-box"
    >
      <el-icon><WarningFilled /></el-icon> {{ enrollError }}
    </p>
    <template v-if="enrollData">
      <div class="enroll">
        <p class="hint">
          {{ t("page.settings.confirmAccountDeletion") }}
        </p>
        <img
          :src="enrollData.qrCodeDataUrl"
          :alt="t('page.settings.n2faQrCode')"
          width="180"
          height="180"
          class="qr"
        >
        <p class="hint">
          {{ t("page.settings.enter") }}
        </p>
        <code class="secret">{{ enrollData.secret }}</code>
        <div class="codes-box">
          <div class="codes-head">
            <span class="codes-title">{{ t("page.settings.toConfirm") }}</span>
            <el-button
              size="small"
              text
              @click="copyBackupCodes"
            >
              <el-icon v-if="copied">
                <Check />
              </el-icon>
              <el-icon v-else>
                <CopyDocument />
              </el-icon>
              {{ copied ? t("page.settings.copied") : t("page.settings.copy") }}
            </el-button>
          </div>
          <div class="codes-grid">
            <code
              v-for="c in enrollData.backupCodes"
              :key="c"
              class="code-item"
            >{{ c }}</code>
          </div>
        </div>
        <label class="field">
          <span class="label">{{ t("page.settings.enterThe6DigitCodeFrom") }}</span>
          <el-input
            v-model="enrollCode"
            inputmode="numeric"
            autocomplete="one-time-code"
            placeholder="123456"
          />
        </label>
      </div>
      <div style="margin-top: 14px">
        <el-button
          type="primary"
          class="w-full"
          :loading="enrollBusy"
          @click="confirmEnroll"
        >
          {{ t("page.settings.finishSetup") }}
        </el-button>
      </div>
    </template>
    <div
      v-else
      class="hint"
      style="padding: 32px 0; text-align: center"
    >
      {{ t("page.settings.generatingSecretKey") }}
    </div>
  </el-dialog>

  <!-- 2FA disable 对话框 -->
  <el-dialog
    v-model="disableOpen"
    :title="t('page.settings.disable2fa')"
    width="360px"
    @closed="disableError = null"
  >
    <p
      v-if="disableError"
      class="alert-box"
    >
      {{ disableError }}
    </p>
    <p class="hint">
      {{ t("page.settings.toPreventMistakesEnterACurrent") }}
    </p>
    <el-input
      v-model="disableCode"
      inputmode="numeric"
      autocomplete="one-time-code"
      :placeholder="t('page.settings.codeRecoveryCode')"
    />
    <template #footer>
      <el-button @click="disableOpen = false">
        {{ t("common.cancel") }}
      </el-button>
      <el-button
        type="danger"
        :loading="disableBusy"
        @click="confirmDisable"
      >
        {{ t("page.settings.confirmDisable") }}
      </el-button>
    </template>
  </el-dialog>

  <!-- OAuth 解绑确认 -->
  <el-dialog
    :model-value="unbindProvider !== null"
    :title="t('page.settings.unlinkSocialAccount')"
    width="360px"
    @update:model-value="(v: boolean) => { if (!v) { unbindProvider = null; unbindError = null; } }"
  >
    <p
      v-if="unbindError"
      class="alert-box"
    >
      {{ unbindError }}
    </p>
    <p class="hint">
      {{ unbindProvider ? t("page.settings.unlinkAfterUnlinkingYouMustSign", { provider: OAUTH_LABEL[unbindProvider] ?? unbindProvider }) : "" }}
    </p>
    <template #footer>
      <el-button @click="() => { unbindProvider = null; unbindError = null; }">
        {{ t("common.cancel") }}
      </el-button>
      <el-button
        type="danger"
        :loading="unbindBusy"
        @click="confirmUnbind"
      >
        {{ t("page.settings.unlink") }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped src="../settings.css"></style>
