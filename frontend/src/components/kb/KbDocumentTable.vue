<script setup lang="ts">
import { useTranslation } from "i18next-vue";
import { DocumentAdd, EditPen, RefreshRight, Share } from "@element-plus/icons-vue";
import { formatRelative } from "@kai/shared/format";
import type { KbDoc, KbStats } from "@/api/kb";

const { t } = useTranslation();
defineProps<{
  docs: KbDoc[];
  canEdit: boolean;
  hasProcessing: boolean;
  stats: KbStats | null;
  reindexMsg: string | null;
  kbLive: boolean;
  /** 后台轮询失败提示（成功后清空；可选，兼容既有调用方/测试） */
  pollError?: string | null;
}>();
const emit = defineEmits<{
  open: [KbDoc];
  share: [KbDoc];
  reindex: [KbDoc];
  remove: [KbDoc];
  upload: [];
}>();

const STATUS_LABEL: Record<string, string> = {
  ready: "page.document-list.ready",
  queued: "page.document-list.queued",
  parsing: "page.document-list.parsing",
  chunking: "page.document-list.chunking",
  vectorizing: "page.document-list.vectorizing",
  failed: "page.document-list.failed",
};</script>

<template>
  <!-- 文档表 -->
  <div class="card">
    <div class="card-head">
      <h3>{{ t("page.document-list.docs") }}</h3>
      <span
        v-if="hasProcessing"
        class="hint"
      >↻ {{ t("page.knowledge-base-[id].processing", { count: stats?.processing ?? 0 }) }}…</span>
      <span
        v-else-if="reindexMsg"
        class="hint"
      >{{ reindexMsg }}</span>
      <span
        v-if="kbLive"
        class="hint"
        aria-live="polite"
      >● {{ t("page.knowledge-base-[id].liveUpdates") }}</span>
      <span
        v-if="pollError"
        class="err"
        role="alert"
      >{{ pollError }}</span>
    </div>
    <div class="card-body">
      <div
        v-if="docs.length === 0"
        class="docs-empty"
      >
        <el-icon
          :size="28"
          color="hsl(var(--primary))"
        >
          <DocumentAdd />
        </el-icon>
        <p class="docs-empty-title">
          {{ t("page.document-list.noDocumentsYet") }}
        </p>
        <p class="docs-empty-sub">
          {{ t("page.document-list.uploadFilesOrAddWebLinks") }}
        </p>
        <el-button
          v-if="canEdit"
          size="small"
          type="primary"
          plain
          @click="emit('upload')"
        >
          {{ t("page.knowledge-base-[id].addDocuments") }}
        </el-button>
      </div>
      <div
        v-for="d in docs"
        :key="d.id"
        class="doc-row"
      >
        <span class="doc-main">
          <span class="doc-name">{{ d.name }}</span>
          <span class="doc-meta">
            {{ d.type }} · {{ t("page.document-list.chunks", { count: d.chunks }) }} · v{{ d.version ?? 1 }} · {{ formatRelative(d.uploadedAt) }}
            <span
              v-if="d.error"
              class="err"
            > · {{ d.error }}</span>
          </span>
        </span>
        <span class="doc-right">
          <el-tooltip
            v-if="d.vectorMissing === true"
            :content="t('page.document-list.vectorIndexIsMissingRetrievalHas')"
            placement="top"
          >
            <span class="badge warn">{{ t("page.document-list.vectorsMissing") }}</span>
          </el-tooltip>
          <span
            class="badge"
            :class="d.status === 'ready' ? 'ok' : d.status === 'failed' ? 'err' : 'warn'"
          >
            {{ t(STATUS_LABEL[d.status] ?? d.status) }}
          </span>
          <el-button
            size="small"
            :icon="EditPen"
            @click="emit('open', d)"
          >
            {{ canEdit ? t("page.document-list.editBody") : t("page.document-list.view") }}
          </el-button>
          <el-tooltip
            v-if="canEdit"
            :content="t('page.share-link-dialog.shareDocument')"
            placement="top"
          >
            <el-button
              size="small"
              :icon="Share"
              :aria-label="t('page.share-link-dialog.shareDocument')"
              @click="emit('share', d)"
            />
          </el-tooltip>
          <el-button
            v-if="!['queued', 'parsing', 'chunking', 'vectorizing'].includes(d.status)"
            size="small"
            :icon="RefreshRight"
            @click="emit('reindex', d)"
          >
            {{ t("page.document-list.rebuildIndex") }}
          </el-button>
          <el-button
            size="small"
            type="danger"
            plain
            @click="emit('remove', d)"
          >
            {{ t("page.document-list.deleteDocument") }}
          </el-button>
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../views/kb-detail.css"></style>
