<script setup lang="ts">
// Agent 报告分享公开页（/r/[id]）：GET /api/agent/public/[id]，密码经
// x-share-password 头。错误码：needPassword/expired/exhausted/disabled/其他。
// 报告正文 markdown 渲染（markdown-it，html:false 防 XSS）+ 引用与评论列表 +
// 复制 / 下载 MD / 打印 PDF。
import { computed, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { useTranslation } from "i18next-vue";
import { Lock, ArrowLeft, CopyDocument, Check, Download, Clock } from "@element-plus/icons-vue";
import { renderMarkdown } from "@/lib/ui/markdown";
import { fetchSharedReport, type SharedReport } from "@/api/share";
import { ApiError } from "@/api/client";
import { formatRelative } from "@kai/shared/format";

const { t } = useTranslation();
const route = useRoute();
const id = String(route.params.id ?? "");

const data = ref<SharedReport | null>(null);
const error = ref<string | null>(null);
const errorCode = ref<string | null>(null);
const loading = ref(true);
const password = ref("");
const pwdError = ref(false);
const copied = ref(false);

async function fetchPublic(pwd?: string) {
  loading.value = true;
  try {
    data.value = await fetchSharedReport(id, pwd);
    error.value = null;
    errorCode.value = null;
    pwdError.value = false;
  } catch (e) {
    data.value = null;
    if (e instanceof ApiError) {
      error.value = e.message ?? null;
      errorCode.value = e.code ?? null;
      if (e.code === "needPassword" && pwd) pwdError.value = true;
    } else {
      error.value = t("page.report-share.failedToLoad");
      errorCode.value = null;
    }
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void fetchPublic();
});

const reportHtml = computed(() => (data.value ? renderMarkdown(data.value.report) : ""));

function copyReport() {
  if (!data.value?.report) return;
  void navigator.clipboard?.writeText(data.value.report);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}

function downloadMd() {
  if (!data.value?.report) return;
  const blob = new Blob([data.value.report], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${data.value.topic}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

function printReport() {
  window.print();
}
</script>

<template>
  <!-- loading -->
  <div
    v-if="loading"
    class="wrap"
  >
    <div class="skeleton" />
    <div class="skeleton tall" />
  </div>

  <!-- 密码门 -->
  <div
    v-else-if="errorCode === 'needPassword'"
    class="center"
  >
    <div class="icon-badge plain">
      <el-icon :size="26">
        <Lock />
      </el-icon>
    </div>
    <h1>{{ t("page.report-share.thisReportIsEncrypted") }}</h1>
    <p class="desc">
      {{ t("page.report-share.enterTheAccessPasswordToView") }}
    </p>
    <p
      v-if="pwdError"
      class="pwd-error"
    >
      {{ t("page.report-share.incorrectPasswordPleaseRetry") }}
    </p>
    <form
      class="pwd-form"
      @submit.prevent="fetchPublic(password)"
    >
      <el-input
        id="report-password"
        v-model="password"
        type="password"
        :placeholder="t('page.report-share.accessPassword')"
        autofocus
      />
      <el-button
        type="primary"
        native-type="submit"
      >
        {{ t("page.report-share.unlock") }}
      </el-button>
    </form>
    <el-button
      text
      size="small"
      tag="a"
      href="/"
    >
      <el-icon><ArrowLeft /></el-icon>{{ t("page.report-share.backToHome") }}
    </el-button>
  </div>

  <!-- 硬错误 -->
  <div
    v-else-if="error"
    class="center"
  >
    <span class="err-icon">
      {{ errorCode === "expired" ? "⏰" : errorCode === "exhausted" ? "🔒" : errorCode === "disabled" ? "🚫" : "📭" }}
    </span>
    <h1>{{ error }}</h1>
    <p class="desc">
      {{
        errorCode === "expired" ? t("page.report-share.thisShareLinkHasExpiredContact")
        : errorCode === "exhausted" ? t("page.report-share.viewLimitReached")
          : errorCode === "disabled" ? t("page.report-share.thisShareLinkHasBeenDisabled")
            : t("page.report-share.thisReportMayHaveBeenDeleted")
      }}
    </p>
    <el-button
      tag="a"
      href="/"
    >
      <el-icon><ArrowLeft /></el-icon>{{ t("page.report-share.backToHome") }}
    </el-button>
  </div>

  <!-- 报告内容 -->
  <div
    v-else-if="data"
    class="wrap"
  >
    <div class="top-row">
      <el-button
        text
        size="small"
        tag="a"
        href="/"
      >
        <el-icon><ArrowLeft /></el-icon>{{ t("page.report-share.back") }}
      </el-button>
      <div class="badges">
        <span
          v-if="data.protected"
          class="chip"
        ><el-icon :size="11"><Lock /></el-icon>{{ t("page.report-share.protected") }}</span>
        <span class="chip">{{ t("page.report-share.knowledgeaiSharedReport") }}</span>
      </div>
    </div>

    <div>
      <h1 class="topic">
        {{ data.topic }}
      </h1>
      <div class="topic-meta">
        <span class="meta-item"><el-icon :size="11"><Clock /></el-icon> {{ formatRelative(data.createdAt) }}</span>
        <span v-if="data.durationMs">{{ t("page.report-share.tookS", { sec: (data.durationMs / 1000).toFixed(1) }) }}</span>
        <span v-if="data.views !== undefined && data.views > 0">{{ t("page.report-share.views", { count: data.views }) }}</span>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>{{ t("page.report-share.researchReport") }}</h2>
        <div class="card-actions">
          <el-button
            size="small"
            @click="copyReport"
          >
            <el-icon v-if="copied">
              <Check />
            </el-icon><el-icon v-else>
              <CopyDocument />
            </el-icon>
            {{ t("common.copy") }}
          </el-button>
          <el-button
            size="small"
            @click="downloadMd"
          >
            <el-icon><Download /></el-icon> MD
          </el-button>
          <el-button
            size="small"
            type="primary"
            @click="printReport"
          >
            PDF
          </el-button>
        </div>
      </div>
      <!-- markdown-it html:false 关闭原始 HTML（XSS 防线在此，规则于 eslint 配置豁免） -->
      <div
        class="report"
        v-html="reportHtml"
      />
    </div>

    <div
      v-if="data.citations.length > 0"
      class="card slim"
    >
      <h3>{{ t("page.report-share.citedSources", { count: data.citations.length }) }}</h3>
      <div class="cites">
        <div
          v-for="c in data.citations"
          :key="c.n"
          class="cite"
        >
          <div class="cite-head">
            <span class="cite-n">{{ c.n }}</span>
            <span class="cite-title">{{ c.title }}</span>
          </div>
          <p class="cite-snippet">
            {{ c.snippet }}
          </p>
          <span class="cite-source">{{ c.source }}</span>
        </div>
      </div>
    </div>

    <div
      v-if="data.comments && data.comments.length > 0"
      class="card slim"
    >
      <h3>{{ t("page.report-share.comments", { count: data.comments.length }) }}</h3>
      <div class="cites">
        <div
          v-for="c in data.comments"
          :key="c.id"
          class="cite"
          :class="{ reply: c.parentId }"
        >
          <div class="cite-head">
            <span class="avatar">{{ (c.userName || "?").charAt(0).toUpperCase() }}</span>
            <span class="cite-title">{{ c.userName }}</span>
            <span
              v-if="c.citeN !== undefined"
              class="chip mini"
            >{{ t("page.report-share.cites", { n: c.citeN }) }}</span>
            <span class="cite-time">{{ formatRelative(c.createdAt) }}</span>
          </div>
          <p class="cite-snippet">
            {{ c.text }}
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../styles/shared-report-view.css"></style>
