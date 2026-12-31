<script setup lang="ts">
// 单个历史调研任务详情面板：报告 Markdown / 执行步骤 / 引用来源，复制、导出、删除入口。
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useTranslation } from "i18next-vue";
import { Check, CopyDocument, Delete, Document, Download } from "@element-plus/icons-vue";
import { formatDateTime, formatRelative } from "@kai/shared/format";
import { getI18nInstance } from "@kai/shared/i18n/translate";
import type { AgentTask, ExportFormat } from "@/api/agent";
import { renderChatMarkdown } from "@/lib/ui/markdown";
import {
  formatLabelKey,
  safeHttpUrl,
  statusLabelKey,
  statusPillClass,
  stepStatusLabelKey,
} from "@/lib/domain/agent-tasks";

const props = defineProps<{
  task: AgentTask | null;
  detailLoading?: boolean;
  deletable?: boolean;
  deleting?: boolean;
  canRunAgent?: boolean;
}>();
const emit = defineEmits<{ remove: [] }>();

const { t } = useTranslation();
const i18n = getI18nInstance();
const locale = computed(() => (i18n.language === "en" ? "en" : "zh-CN"));
const activeTab = ref<"report" | "steps" | "citations">("report");
const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => props.task?.id,
  () => {
    activeTab.value = "report";
    copied.value = false;
  }
);

const reportHtml = computed(() =>
  props.task?.report ? renderChatMarkdown(props.task.report) : ""
);

const exportOptions = computed(() => [
  { value: "md", label: "Markdown (.md)" },
  { value: "pdf", label: t("page.agent.pdfPrintToSave") },
  { value: "pptx", label: t("page.agent.pptxSlides") },
  { value: "mindmap", label: t("page.agent.mindMapOpml") },
]);

function copyReport() {
  if (!props.task?.report) return;
  void navigator.clipboard?.writeText(props.task.report);
  copied.value = true;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => (copied.value = false), 1500);
}

function doExport(cmd: string) {
  if (!props.task) return;
  const fmt = cmd as ExportFormat;
  const url = `/api/agent/tasks/${encodeURIComponent(props.task.id)}/export?format=${fmt}`;
  if (fmt === "pdf") {
    window.open(url, "_blank");
    return;
  }
  const a = document.createElement("a");
  a.href = url;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function onReportClick(ev: MouseEvent) {
  const el = (ev.target as HTMLElement | null)?.closest?.(".cite-chip");
  if (el) activeTab.value = "citations";
}

onBeforeUnmount(() => {
  if (copyTimer) clearTimeout(copyTimer);
});
</script>

<template>
  <div class="card detail-card">
    <div
      v-if="!task"
      class="detail-empty"
    >
      <el-icon :size="32">
        <Document />
      </el-icon>
      <p>{{ t("page.agent.noPastTasks") }}</p>
      <router-link
        v-if="canRunAgent"
        to="/agent"
        class="btn outline small"
      >
        {{ t("page.agent-tasks.newResearch") }}
      </router-link>
    </div>
    <template v-else>
      <div class="detail-head">
        <div class="detail-badges">
          <span
            class="status-pill"
            :class="statusPillClass(task.status)"
          >
            {{ t(statusLabelKey(task.status)) }}
          </span>
          <span class="format-badge">{{ t(formatLabelKey(task.outputFormat)) }}</span>
          <span
            v-if="task.kbName"
            class="kb-badge"
          >
            {{ task.kbName }}
          </span>
          <span
            v-if="task.userName"
            class="owner-badge"
          >
            {{ t("page.agent-tasks.ownerLabel", { name: task.userName }) }}
          </span>
        </div>
        <h3 class="detail-title">
          {{ task.topic }}
        </h3>
        <p class="detail-meta">
          {{ t("page.agent-tasks.createdAt", { time: formatDateTime(task.createdAt, locale) }) }}
          · {{ t("page.agent-tasks.reportUpdatedAt", { time: formatRelative(task.updatedAt, locale) }) }}
          <template v-if="task.durationMs">
            · {{ t("page.agent.tookS", { s: (task.durationMs / 1000).toFixed(1) }) }}
          </template>
          <span
            v-if="detailLoading"
            class="syncing"
          >
            · ↻
          </span>
        </p>
        <div class="detail-actions">
          <router-link
            v-slot="{ navigate }"
            :to="`/agent?task=${task.id}`"
            custom
          >
            <el-button
              size="small"
              @click="navigate"
            >
              {{ t("page.agent-tasks.openInWorkspace") }}
            </el-button>
          </router-link>
          <el-button
            v-if="task.report"
            size="small"
            @click="copyReport"
          >
            <el-icon :size="14">
              <component :is="copied ? Check : CopyDocument" />
            </el-icon>
            {{ t("common.copy") }}
          </el-button>
          <el-dropdown
            v-if="task.report"
            @command="doExport"
          >
            <el-button
              size="small"
              :icon="Download"
            >
              {{ t("page.agent.export") }}
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item
                  v-for="opt in exportOptions"
                  :key="opt.value"
                  :command="opt.value"
                >
                  {{ opt.label }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-button
            v-if="deletable"
            size="small"
            type="danger"
            plain
            :icon="Delete"
            :loading="deleting"
            @click="emit('remove')"
          >
            {{ t("common.delete") }}
          </el-button>
        </div>
      </div>

      <div class="detail-tabs">
        <el-radio-group
          v-model="activeTab"
          size="small"
        >
          <el-radio-button value="report">
            {{ t("page.agent.report") }}
          </el-radio-button>
          <el-radio-button value="steps">
            {{ t("page.agent.execution") }} ({{ task.steps?.length ?? 0 }})
          </el-radio-button>
          <el-radio-button value="citations">
            {{ t("page.agent.citations") }} ({{ task.citations?.length ?? 0 }})
          </el-radio-button>
        </el-radio-group>
      </div>

      <div class="detail-body">
        <template v-if="activeTab === 'report'">
          <!-- renderChatMarkdown: markdown-it html:false，无脚本注入面 -->
          <!-- eslint-disable vue/no-v-html -->
          <div
            v-if="reportHtml"
            class="report-body"
            @click="onReportClick"
            v-html="reportHtml"
          />
          <!-- eslint-enable vue/no-v-html -->
          <p
            v-else
            class="no-report"
          >
            {{ t("page.agent-tasks.emptyReport") }}
          </p>
        </template>

        <div
          v-else-if="activeTab === 'steps'"
          class="steps-list"
        >
          <div
            v-for="(s, i) in task.steps"
            :key="i"
            class="step-row"
          >
            <div class="step-head">
              <span class="step-name">{{ s.name || s.role }}</span>
              <span class="step-status">{{ t(stepStatusLabelKey(s.status)) }} · {{ s.progress }}%</span>
            </div>
            <div class="step-bar">
              <div
                class="step-bar-fill"
                :style="{ width: `${Math.min(100, Math.max(0, s.progress))}%` }"
              />
            </div>
            <p
              v-if="s.detail"
              class="step-detail"
            >
              {{ s.detail }}
            </p>
          </div>
        </div>

        <div
          v-else
          class="citations-list"
        >
          <div
            v-for="c in task.citations"
            :key="c.n"
            class="citation-row"
          >
            <span class="cite-n">[{{ c.n }}]</span>
            <div class="cite-main">
              <div class="cite-title">
                <a
                  v-if="safeHttpUrl(c.source)"
                  :href="safeHttpUrl(c.source) ?? undefined"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {{ c.title }}
                </a>
                <template v-else>
                  {{ c.title }}
                </template>
              </div>
              <p class="cite-source">
                {{ c.source }}
              </p>
              <p
                v-if="c.snippet"
                class="cite-snippet"
              >
                {{ c.snippet }}
              </p>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped src="../../views/agent-tasks-view.css"></style>
