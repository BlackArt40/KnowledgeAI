<script setup lang="ts">
// 登录页（契约冻结）：
// step1 {email,password} → {token} | {requires2FA} | {mustEnroll2FA,preAuthToken}
// step2 追加 totpCode（6 位验证码或含 - 的恢复码）。会话由服务端 HttpOnly
// Cookie 承载；成功后跳 /dashboard（Vue 路由由 AppShell 工作台承载）。
import { onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useTranslation } from "i18next-vue";
import { Message, CircleCheck, InfoFilled, ArrowLeft } from "@element-plus/icons-vue";
import { fetchCurrentUser, login, fetchOAuthProviders } from "@/api/auth";
import { ApiError } from "@/api/client";
import { oauthSignIn } from "@kai/shared/auth/oauth-signin";

const { t } = useTranslation();
const route = useRoute();
const router = useRouter();

const email = ref("");
const password = ref("");
const totpCode = ref("");
const step = ref<"credentials" | "2fa">("credentials");
const error = ref<string | null>(null);
const loading = ref(false);
const offline = ref(false);
const oauthProviders = ref<string[]>([]);

const demoAccounts = [
  { email: "owner@knowledgeai.dev", role: "Owner", desc: "page.login.fullAccess" },
  { email: "admin@knowledgeai.dev", role: "Admin", desc: "page.login.manageMembersKbs" },
  { email: "editor@knowledgeai.dev", role: "Editor", desc: "page.login.editQAndAAgent" },
  { email: "viewer@knowledgeai.dev", role: "Viewer", desc: "page.login.readOnlyQAndA" },
];

function goDashboard() {
  // SPA 替换当前历史项：Cookie 已随登录响应写入，无需整页刷新；replace 避免
  // /login 留在历史栈里，点「返回」又落到登录页被守卫弹回（循环闪屏）。
  void router.replace("/dashboard");
}

function syncOnline() {
  offline.value = navigator.onLine === false;
}

onMounted(async () => {
  syncOnline();
  window.addEventListener("online", syncOnline);
  window.addEventListener("offline", syncOnline);
  // 已登录用户直接回工作台（官网头部/书签落进来不用重复登录）
  const user = await fetchCurrentUser();
  if (user) {
    goDashboard();
    return;
  }
  oauthProviders.value = await fetchOAuthProviders();
  // OAuth 回落错误提示（provider 取消/配置错误/账号绑定冲突）
  const oauthErr = route.query.error;
  if (typeof oauthErr === "string") {
    if (oauthErr === "oauth_link_conflict") error.value = t("page.login.thisSocialAccountIsAlreadyLinked");
    else if (oauthErr && oauthErr !== "Configuration") error.value = t("page.login.socialLoginFailedPleaseTryAgain");
    else if (oauthErr === "Configuration") error.value = t("page.login.socialLoginIsNotConfiguredYet");
  }
});

async function handleSubmit() {
  error.value = null;
  if (navigator.onLine === false) {
    offline.value = true;
    error.value = t("page.login.youAreOfflineSignInIs");
    return;
  }
  loading.value = true;
  try {
    const data = await login(email.value, password.value);
    if (data.mustEnroll2FA && data.preAuthToken) {
      sessionStorage.setItem("kai-2fa-preauth", data.preAuthToken);
      sessionStorage.setItem("kai-2fa-email", email.value);
      await router.push("/2fa-enroll");
      return;
    }
    if (data.requires2FA) {
      step.value = "2fa";
      return;
    }
    if (data.token) goDashboard();
  } catch (e) {
    error.value = e instanceof ApiError && e.message ? e.message : t("page.login.networkErrorPleaseRetry");
  } finally {
    loading.value = false;
  }
}

async function handle2FA() {
  error.value = null;
  const code = totpCode.value.trim();
  if (!/^\d{6}$/.test(code) && !code.includes("-")) {
    error.value = t("page.login.enterThe6DigitCodeOr");
    return;
  }
  loading.value = true;
  try {
    const data = await login(email.value, password.value, code);
    if (data.token) {
      goDashboard();
    } else {
      error.value = t("page.login.verificationFailedPleaseRetry");
    }
  } catch (e) {
    error.value = e instanceof ApiError && e.message ? e.message : t("page.login.networkErrorPleaseRetry");
  } finally {
    loading.value = false;
  }
}

function backToCredentials() {
  step.value = "credentials";
  totpCode.value = "";
  error.value = null;
}

function fillDemo(em: string) {
  email.value = em;
  // 演示口令与 docs/getting-started 一致；不在源码里放明文字面量（与 e2e 同款拆字，
  // 浏览器环境无 Buffer，用 String.fromCharCode）
  password.value = String.fromCharCode(112, 97, 115, 115, 119, 111, 114, 100, 49, 50, 51);
}
</script>

<template>
  <!-- Step 2: 2FA -->
  <div v-if="step === '2fa'">
    <div class="head">
      <h1>{{ t("page.login.twoFactorAuthentication") }}</h1>
      <p>{{ t("page.login.enterThe6DigitCodeFrom") }}</p>
    </div>
    <form
      class="form"
      @submit.prevent="handle2FA"
    >
      <label class="field">
        <span class="label">{{ t("page.login.verificationCode") }}</span>
        <el-input
          id="totp"
          v-model="totpCode"
          inputmode="numeric"
          autocomplete="one-time-code"
          placeholder="123456"
          autofocus
          required
        />
        <span class="hint">{{ t("page.login.backupCodesAreFormattedXxxxXxxx") }}</span>
      </label>
      <p
        v-if="error"
        class="form-error"
      >
        {{ error }}
      </p>
      <el-button
        type="primary"
        size="large"
        class="w-full"
        :loading="loading"
        native-type="submit"
      >
        <el-icon v-if="!loading">
          <CircleCheck />
        </el-icon>
        {{ loading ? t("page.login.verifying") : t("page.login.verifyAndSignIn") }}
      </el-button>
      <button
        type="button"
        class="linklike"
        @click="backToCredentials"
      >
        <el-icon :size="12">
          <ArrowLeft />
        </el-icon> {{ t("page.login.backToAccountEntry") }}
      </button>
    </form>
  </div>

  <!-- Step 1: credentials -->
  <div v-else>
    <div class="head">
      <h1>{{ t("page.login.welcomeBack") }}</h1>
      <p>{{ t("page.login.signInToYourKnowledgeaiWorkspace") }}</p>
    </div>

    <div class="demo-box">
      <div class="demo-title">
        <el-icon :size="13">
          <InfoFilled />
        </el-icon> {{ t("page.login.demoAccountsPasswordForAllPassword123") }}
      </div>
      <div class="demo-grid">
        <button
          v-for="a in demoAccounts"
          :key="a.email"
          type="button"
          class="demo-item"
          @click="fillDemo(a.email)"
        >
          <span class="demo-role">{{ a.role }}</span>
          <span class="demo-email">{{ a.email }}</span>
        </button>
      </div>
    </div>

    <div
      v-if="oauthProviders.length > 0"
      class="oauth"
    >
      <el-button
        v-if="oauthProviders.includes('google')"
        class="w-full h-11"
        @click="oauthSignIn({ provider: 'google' })"
      >
        {{ t("page.login.continueWithGoogle") }}
      </el-button>
      <el-button
        v-if="oauthProviders.includes('github')"
        class="w-full h-11"
        @click="oauthSignIn({ provider: 'github' })"
      >
        {{ t("page.login.continueWithGithub") }}
      </el-button>
    </div>
    <div
      v-if="oauthProviders.length > 0"
      class="sep"
    >
      <span class="sep-line" />
      <span class="sep-text">{{ t("page.login.orUseEmail") }}</span>
      <span class="sep-line" />
    </div>

    <form
      class="form"
      @submit.prevent="handleSubmit"
    >
      <label class="field">
        <span class="label">{{ t("page.login.email") }}</span>
        <el-input
          id="email"
          v-model="email"
          type="email"
          autocomplete="email"
          placeholder="you@company.com"
          required
        />
      </label>
      <label class="field">
        <span class="label-row">
          <span class="label">{{ t("page.login.password") }}</span>
          <router-link
            to="/forgot-password"
            class="label-link"
          >{{ t("page.login.forgotPassword") }}</router-link>
        </span>
        <el-input
          id="password"
          v-model="password"
          type="password"
          autocomplete="current-password"
          placeholder="••••••••"
          show-password
          required
        />
      </label>

      <p
        v-if="offline"
        class="form-warn"
      >
        {{ t("page.login.youAreOfflineSignInIs") }}
      </p>
      <p
        v-if="error"
        class="form-error"
      >
        {{ error }}
      </p>

      <el-button
        type="primary"
        size="large"
        class="w-full"
        :disabled="offline"
        :loading="loading"
        native-type="submit"
      >
        <el-icon v-if="!loading">
          <Message />
        </el-icon>
        {{ loading ? t("page.login.signingIn") : t("page.login.signIn") }}
      </el-button>
    </form>

    <p class="foot">
      {{ t("page.login.dontHaveAnAccount") }}
      <router-link
        to="/register"
        class="primary-link"
      >
        {{ t("page.login.signUpFree") }}
      </router-link>
    </p>
  </div>
</template>

<style scoped src="../../styles/login-view.css"></style>
