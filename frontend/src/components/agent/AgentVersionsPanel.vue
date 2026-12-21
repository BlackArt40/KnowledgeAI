<script setup lang="ts">
// 报告版本历史 + diff 面板（P1-5：从 AgentView.vue 拆出的子组件；样式在全局
// `@/styles/agent-view.css`，类名保持不变）。版本列表 + 选中版本与当前正文的
// 行级 diff；恢复权限由父级 `canEdit` 控制，实际操作通过 `restore` 事件交回父级
// （父级负责 API 调用与任务刷新）。
import { computed, ref, watch } from "vue";
import { useTranslation } from "i18next-vue";
import { Close, Document, RefreshRight } from "@element-plus/icons-vue";
import { formatDateTime } from "@kai/shared/format";
import { diffLines, type DiffLine } from "@kai/shared/agent/diff";
import type { ReportVersion } from "@kai/shared/agent/types";

const props = defineProps<{
  versions: ReportVersion[];
  currentReport: string;
  canEdit: boolean;
  restoreBusy: boolean;
}>();
const emit = defineEmits<{ restore: [v: ReportVersion] }>();

const { t, i18next } = useTranslation();

const diffVid = ref<string | null>(null);
const diffLinesState = ref<DiffLine[]>([]);
const diffSelected = computed(() => props.versions.find((v) => v.id === diffVid.value) ?? null);

function showDiff(v: ReportVersion) {
  diffVid.value = v.id;
  diffLinesState.value = diffLines(v.content, props.currentReport);
}
function onRestore(v: ReportVersion) {
  emit("restore", v);
}

// 正文变化（恢复版本 / 重新加载任务）后丢弃旧 diff（原实现由父级 diffVid=null）
watch(
  () => props.currentReport,
  () => {
    diffVid.value = null;
    diffLinesState.value = [];
  }
);

const addedCount = computed(() => diffLinesState.value.filter((d) => d.op === "add").length);
const removedCount = computed(() => diffLinesState.value.filter((d) => d.op === "remove").length);
</script>

<template>
  <div class="versions">
    <div
      v-for="v in versions"
      :key="v.id"
      class="version"
      :class="{ active: diffVid === v.id }"
    >
      <el-icon
        :size="13"
        class="v-ico"
      >
        <Document />
      </el-icon>
      <div class="v-main">
        <div class="v-label">
          {{ v.label }}
        </div>
        <div class="v-time">
          {{ formatDateTime(v.createdAt, i18next.language) }}{{ v.author ? ` · ${v.author}` : "" }}
        </div>
      </div>
      <el-button
        size="small"
        text
        @click="showDiff(v)"
      >
        {{ t("page.agent.compareWithCurrent") }}
      </el-button>
      <el-button
        v-if="canEdit"
        size="small"
        text
        :icon="RefreshRight"
        :disabled="restoreBusy"
        @click="onRestore(v)"
      >
        {{ t("page.agent.restore") }}
      </el-button>
    </div>
    <p
      v-if="versions.length === 0"
      class="empty-hint"
    >
      {{ t("page.agent.noVersionHistory") }}
    </p>
  </div>
  <div v-if="diffSelected">
    <div class="diff-head">
      <span class="diff-title">{{ t("page.agent.diffOfVsCurrent", { label: diffSelected.label }) }}</span>
      <el-button
        size="small"
        text
        :icon="Close"
        @click="diffVid = null"
      >
        {{ t("common.close") }}
      </el-button>
    </div>
    <p
      v-if="diffLinesState.every((d) => d.op === 'equal')"
      class="empty-hint"
    >
      {{ t("page.agent.theTwoVersionsAreIdentical") }}
    </p>
    <template v-else>
      <div class="diff-stat">
        <span class="add">+{{ addedCount }} {{ t("page.agent.added") }}</span>
        <span class="del">-{{ removedCount }} {{ t("page.agent.removed") }}</span>
      </div>
      <div class="diff-view">
        <div
          v-for="(d, i) in diffLinesState"
          :key="i"
          class="diff-line"
          :class="d.op"
        >
          <span class="diff-op">{{ d.op === "add" ? "+" : d.op === "remove" ? "-" : " " }}</span>{{ d.text || " " }}
        </div>
      </div>
    </template>
  </div>
</template>
