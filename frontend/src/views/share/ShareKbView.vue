<script setup lang="ts">
// 知识库公开分享页（共享与分发，令牌即凭据）：GET /api/share/kb/[token]。
// 密码经 x-share-password 头传递；错误码 → UI：needPassword(401)/expired(410)/
// exhausted(403)/notFound(404)。文档正文按需拉取（?doc=id），不额外消耗次数。
import { onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { useTranslation } from "i18next-vue";
import { ArrowLeft, Clock, Collection, Hide, Link as LinkIcon, Lock } from "@element-plus/icons-vue";
import { fetchSharedKb, type SharedKb, type ShareErrorCode } from "@/api/share";
import { ApiError } from "@/api/client";
import { formatRelative, formatSize } from "@kai/shared/format";

const { t } = useTranslation();
const route = useRoute();
const token = String(route.params.token ?? "");

const data = ref<SharedKb | null>(null);
const errorCode = ref<ShareErrorCode | null>(null);
const pwd = ref("");
const pwdError = ref(false);
const loading = ref(true);
/** 已通过密码门的密码：按需拉取文档预览时要复用 */
const unlockedPassword = ref<string | undefined>(undefined);

async function fetchPublic(pwd?: string) {
  loading.value = true;
  errorCode.value = null;
  try {
    data.value = await fetchSharedKb(token, pwd);
    unlockedPassword.value = pwd;
  } catch (e) {
    errorCode.value = e instanceof ApiError ? ((e.code as ShareErrorCode) ?? "notFound") : "notFound";
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void fetchPublic();
});

async function submitPassword() {
  pwdError.value = false;
  try {
    data.value = await fetchSharedKb(token, pwd.value);
    unlockedPassword.value = pwd.value;
    errorCode.value = null;
  } catch (e) {
    const err = e as { status?: number; code?: string };
    if (err.status === 401) pwdError.value = true;
    else errorCode.value = (err.code as ShareErrorCode) ?? "notFound";
  }
}

// ── 文档预览（按需拉取，失败不影响列表）──────────────────────────────────
const activeId = ref<string | null>(null);
const preview = ref<{ id: string; name: string; content: string } | null>(null);
const previewLoading = ref(false);
const previewError = ref<string | null>(null);

async function toggleDoc(id: string) {
  if (activeId.value === id) {
    activeId.value = null;
    preview.value = null;
    previewError.value = null;
    return;
  }
  activeId.value = id;
  preview.value = null;
  previewError.value = null;
  previewLoading.value = true;
  try {
    const d = await fetchSharedKb(token, unlockedPassword.value, id);
    preview.value = d.doc
      ? { id: d.doc.id, name: d.doc.name, content: d.doc.content }
      : null;
  } catch (e) {
    previewError.value = e instanceof ApiError && e.message ? e.message : t("common.requestFailed");
  } finally {
    previewLoading.value = false;
  }
}

type HardError = Exclude<ShareErrorCode, "needPassword">;
const errorUi: Record<HardError, { icon: typeof Clock }> = {
  expired: { icon: Clock },
  exhausted: { icon: Hide },
  notFound: { icon: LinkIcon },
};
const errorTitles: Record<HardError, string> = {
  expired: "page.share-kb.linkExpired",
  exhausted: "page.share-kb.viewLimitReached",
  notFound: "page.share-kb.invalidLink",
};
const errorDescs: Record<HardError, string> = {
  expired: "page.share-kb.thisShareLinkHasExpiredAsk",
  exhausted: "page.share-kb.thisShareLinkHasReachedIts",
  notFound: "page.share-kb.thisShareLinkDoesNotExist",
};
</script>

<template>
  <!-- loading -->
  <div
    v-if="loading"
    class="center"
  >
    <div class="spinner" />
  </div>

  <!-- 硬错误（expired/exhausted/notFound） -->
  <div
    v-else-if="errorCode && errorCode !== 'needPassword'"
    class="center"
  >
    <div class="icon-badge">
      <el-icon :size="26">
        <component :is="errorUi[errorCode as HardError].icon" />
      </el-icon>
    </div>
    <h1>{{ t(errorTitles[errorCode as HardError]) }}</h1>
    <p class="desc">
      {{ t(errorDescs[errorCode as HardError]) }}
    </p>
    <el-button
      tag="a"
      href="/"
    >
      <el-icon><ArrowLeft /></el-icon>{{ t("page.share-kb.backToHome") }}
    </el-button>
  </div>

  <!-- 密码门 -->
  <div
    v-else-if="errorCode === 'needPassword' || !data"
    class="center"
  >
    <div class="icon-badge">
      <el-icon :size="26">
        <Lock />
      </el-icon>
    </div>
    <h1>{{ t("page.share-kb.passwordRequired") }}</h1>
    <p class="desc">
      {{ t("page.share-kb.thisSharedKnowledgeBaseIsPassword") }}
    </p>
    <form
      class="pwd-form"
      @submit.prevent="submitPassword"
    >
      <el-input
        id="share-password"
        v-model="pwd"
        type="password"
        :placeholder="t('page.share-kb.accessPassword')"
        autofocus
      />
      <p
        v-if="pwdError"
        class="pwd-error"
      >
        {{ t("page.share-kb.incorrectPasswordPleaseRetry") }}
      </p>
      <el-button
        type="primary"
        native-type="submit"
      >
        {{ t("page.share-kb.viewContent") }}
      </el-button>
    </form>
  </div>

  <!-- 知识库内容 -->
  <div
    v-else
    class="kb-page"
  >
    <div class="kb-in">
      <div class="meta-row">
        <el-icon :size="14">
          <Collection />
        </el-icon>
        <span>{{ t("page.share-kb.sharedKnowledgeBase") }}</span>
        <span class="views">{{ t("page.share-kb.viewCount", { count: data.views }) }}</span>
      </div>

      <header class="kb-head">
        <span class="kb-avatar">{{ data.kb.initial || data.kb.name.charAt(0) }}</span>
        <div class="kb-title">
          <h1>{{ data.kb.name }}</h1>
          <p
            v-if="data.kb.desc"
            class="kb-desc"
          >
            {{ data.kb.desc }}
          </p>
          <p class="kb-meta">
            {{ t("page.share-kb.documents", { count: data.docs.length }) }}
            <template v-if="data.maxViews !== null">
              · {{ t("page.share-kb.viewsProgress", { views: data.views, max: data.maxViews }) }}
            </template>
            <template v-if="data.expiresAt">
              · {{ t("page.share-kb.validUntil", { date: new Date(data.expiresAt).toLocaleDateString() }) }}
            </template>
          </p>
        </div>
      </header>

      <div class="card card-body">
        <div
          v-if="data.docs.length === 0"
          class="empty"
        >
          {{ t("page.share-kb.noDocumentsInThisKnowledgeBase") }}
        </div>
        <div
          v-for="d in data.docs"
          :key="d.id"
          class="doc-item"
        >
          <button
            type="button"
            class="doc-head"
            :aria-expanded="activeId === d.id"
            @click="toggleDoc(d.id)"
          >
            <span class="doc-main">
              <span class="doc-name">{{ d.name }}</span>
              <span class="doc-meta">
                {{ d.type === "web" ? t("page.share-kb.webLink") : formatSize(d.size) }}
                · {{ formatRelative(d.uploadedAt) }}
                <template v-if="d.snippet"> · {{ d.snippet }}</template>
              </span>
            </span>
            <span class="doc-action">{{ activeId === d.id ? t("page.share-kb.hide") : t("page.share-kb.view") }}</span>
          </button>
          <div
            v-if="activeId === d.id"
            class="doc-preview"
          >
            <p
              v-if="previewLoading"
              class="hint"
            >
              {{ t("page.share-kb.loadingPreview") }}
            </p>
            <p
              v-else-if="previewError"
              class="err"
            >
              {{ previewError }}
            </p>
            <pre
              v-else
              class="doc-content"
            >{{ preview?.content || t("page.share-kb.noTextPreviewAvailableForThis") }}</pre>
          </div>
        </div>
      </div>

      <p class="foot">
        {{ t("page.share-kb.incorrectPasswordPleaseRetry0") }} · <a
          href="/"
          class="underline"
        >{{ t("page.share-kb.learnAboutKnowledgeai") }}</a>
      </p>
    </div>
  </div>
</template>

<style scoped src="../../styles/share-kb-view.css"></style>
