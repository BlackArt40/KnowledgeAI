<script setup lang="ts">
// 全部历史调研任务页：仪表盘 Agent 任务「全部」与 Agent 调研页头部入口共用。
// 左列筛选 + 分页任务列表（带报告摘要），右列复用 AgentTaskDetailPanel 查看任务内容。
import { useRouter } from "vue-router";
import { ArrowLeft, Plus, RefreshRight, Search } from "@element-plus/icons-vue";
import { formatLabelKey, plainSnippet, statusLabelKey, statusPillClass } from "@/lib/domain/agent-tasks";
import AgentTaskDetailPanel from "@/components/agent/AgentTaskDetailPanel.vue";
import { useAgentTasksView } from "./agent/useAgentTasksView";

const router = useRouter();
const {
  t, tasks, filteredTasks, paginatedTasks, counts,
  selectedId, selectedTask, loading, detailLoading, error, actionError, deleting,
  scope, search, statusFilter, formatFilter, page, pageSize,
  canRunAgent, canDelete, selectTask, refresh, resetFilters, removeSelected, relTime,
} = useAgentTasksView();
</script>

<template>
  <div class="wrap">
    <router-link
      to="/agent"
      class="back-link"
    >
      <el-icon :size="14">
        <ArrowLeft />
      </el-icon>
      {{ t("page.agent-tasks.backToResearch") }}
    </router-link>

    <div class="head">
      <div class="head-text">
        <h2>{{ t("page.agent-tasks.title") }}</h2>
        <p class="sub">
          {{ t("page.agent-tasks.subtitle") }}
        </p>
      </div>
      <el-button
        v-if="canRunAgent"
        type="primary"
        :icon="Plus"
        @click="router.push('/agent')"
      >
        {{ t("page.agent-tasks.newResearch") }}
      </el-button>
    </div>

    <div class="card filter-card">
      <el-radio-group
        v-model="scope"
        size="small"
        class="scope-switch"
      >
        <el-radio-button value="mine">
          {{ t("page.agent-tasks.myTasks") }}
        </el-radio-button>
        <el-radio-button value="workspace">
          {{ t("page.agent-tasks.workspaceTasks") }}
        </el-radio-button>
      </el-radio-group>
      <div class="filters">
        <el-input
          v-model="search"
          clearable
          :prefix-icon="Search"
          :placeholder="t('page.agent-tasks.searchPlaceholder')"
          :aria-label="t('page.agent-tasks.searchPlaceholder')"
        />
        <el-select
          v-model="statusFilter"
          class="status-select"
          :aria-label="t('page.agent-tasks.allStatuses')"
        >
          <el-option
            value="all"
            :label="t('page.agent-tasks.allStatuses')"
          />
          <el-option
            value="queued"
            :label="t('page.dashboard.queued')"
          />
          <el-option
            value="running"
            :label="t('page.agent.running')"
          />
          <el-option
            value="done"
            :label="t('page.agent.done')"
          />
          <el-option
            value="failed"
            :label="t('page.dashboard.failed')"
          />
        </el-select>
        <el-select
          v-model="formatFilter"
          class="format-select"
          :aria-label="t('page.agent-tasks.allFormats')"
        >
          <el-option
            value="all"
            :label="t('page.agent-tasks.allFormats')"
          />
          <el-option
            value="report"
            :label="t('page.agent.researchReport')"
          />
          <el-option
            value="ppt"
            :label="t('page.agent.pptOutline')"
          />
          <el-option
            value="mindmap"
            :label="t('page.agent.mindMap')"
          />
        </el-select>
        <el-button
          :icon="RefreshRight"
          :loading="loading"
          @click="refresh()"
        >
          {{ t("page.admin.refresh") }}
        </el-button>
      </div>
      <div class="summary-chips">
        <span class="chip">{{ t("page.agent-tasks.totalTasks", { count: counts.total }) }}</span>
        <span class="chip chip-ok">{{ t("page.agent-tasks.doneCount", { count: counts.done }) }}</span>
        <span class="chip chip-run">{{ t("page.agent-tasks.runningCount", { count: counts.active }) }}</span>
        <span
          v-if="counts.failed > 0"
          class="chip chip-bad"
        >
          {{ t("page.agent-tasks.failedCount", { count: counts.failed }) }}
        </span>
      </div>
    </div>

    <p
      v-if="error || actionError"
      class="alert-box"
      role="alert"
    >
      {{ error || actionError }}
    </p>

    <div class="tasks-layout">
      <div class="card list-card">
        <div
          v-if="loading && filteredTasks.length === 0"
          class="list-sk"
        >
          <div
            v-for="n in 4"
            :key="n"
            class="sk"
          />
        </div>
        <template v-else-if="filteredTasks.length > 0">
          <div class="task-items">
            <button
              v-for="item in paginatedTasks"
              :key="item.id"
              type="button"
              class="task-item"
              :class="{ active: selectedId === item.id }"
              @click="selectTask(item.id)"
            >
              <span class="ti-top">
                <span
                  class="status-pill"
                  :class="statusPillClass(item.status)"
                >
                  {{ t(statusLabelKey(item.status)) }}
                </span>
                <span class="ti-format">{{ t(formatLabelKey(item.outputFormat)) }}</span>
              </span>
              <span class="ti-topic">{{ item.topic }}</span>
              <span
                v-if="plainSnippet(item.report)"
                class="ti-snippet"
              >
                {{ plainSnippet(item.report) }}
              </span>
              <span class="ti-meta">
                <span v-if="scope === 'workspace' && (item.userName || item.userId)">
                  {{ item.userName || item.userId }} ·
                </span>
                <span v-if="item.kbName">
                  {{ item.kbName }} ·
                </span>{{ relTime(item.updatedAt) }}
              </span>
            </button>
          </div>
          <div
            v-if="filteredTasks.length > pageSize"
            class="pager"
          >
            <el-pagination
              v-model:current-page="page"
              :page-size="pageSize"
              :total="filteredTasks.length"
              layout="prev, pager, next"
              small
              background
            />
          </div>
        </template>
        <div
          v-else
          class="list-empty"
        >
          <p>{{ filteredTasks.length === 0 && tasks.length > 0 ? t("page.agent-tasks.noMatch") : t("page.agent.noPastTasks") }}</p>
          <el-button
            v-if="tasks.length > 0"
            size="small"
            @click="resetFilters"
          >
            {{ t("page.admin.reset") }}
          </el-button>
        </div>
      </div>

      <AgentTaskDetailPanel
        :task="selectedTask"
        :detail-loading="detailLoading"
        :deletable="canDelete(selectedTask)"
        :deleting="deleting"
        :can-run-agent="canRunAgent"
        @remove="removeSelected"
      />
    </div>
  </div>
</template>

<style scoped src="./agent-tasks-view.css"></style>
