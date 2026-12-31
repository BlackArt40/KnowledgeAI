<script setup lang="ts">
// Agent 调研页：模板 + 图标/子组件装配；数据与交互逻辑在 ./agent/useAgentView。
import {
  MagicStick,
  EditPen,
  Check,
  Close,
  CopyDocument,
  Share,
  Download,
  Document,
} from "@element-plus/icons-vue";
import "@/styles/agent-view.css";
import AgentComposer from "@/components/agent/AgentComposer.vue";
import AgentRunPanel from "@/components/agent/AgentRunPanel.vue";
import AgentShareDialog from "@/components/agent/AgentShareDialog.vue";
import AgentSideColumn from "@/components/agent/AgentSideColumn.vue";
import AgentVersionsPanel from "@/components/agent/AgentVersionsPanel.vue";
import AgentCommentsPanel from "@/components/agent/AgentCommentsPanel.vue";
import { useAgentView } from "./agent/useAgentView";

const {
  t, kbs, kbId, topic, format, depth, template, enabledAgents, running, task, history,
  highlightN, copied, runError, activeTab, editing, editText, saving, shareOpen, reportHtml,
  loadTask, myUserId, canEditReport, canManageTeam, run, stopRun, pickTemplate, toggleAgent,
  copyText, exportItems, doExport, startEdit, saveEdit, onReportClick, dagNodes, dagEdges,
  sortedSteps, showTimeline, versions, restoreBusy, restore, onTabChange, shareCfg, shareEnabled,
  shareDays, sharePassword, shareMaxViews, shareSaving, openShare, saveShare, shareUrl, durationText,
} = useAgentView();
</script>

<template>
  <div class="agent-page">
    <div class="page-head">
      <div class="page-head-top">
        <div>
          <h2>
            <el-icon
              :size="18"
              class="head-ico"
            >
              <MagicStick />
            </el-icon>
            {{ t("page.agent.agentResearch") }}
          </h2>
          <p class="sub">
            {{ t("page.agent.multipleAgentsCollaboratePlanRetrieve") }}
          </p>
        </div>
        <router-link
          v-slot="{ navigate }"
          to="/agent/tasks"
          custom
        >
          <el-button
            size="small"
            @click="navigate"
          >
            {{ t("page.agent-tasks.allTasks") }}
          </el-button>
        </router-link>
      </div>
    </div>

    <!-- composer（viewer 只读：不能发起调研，只看/评论已有报告） -->
    <AgentComposer
      v-if="canEditReport"
      :topic="topic"
      :kb-id="kbId"
      :kbs="kbs"
      :format="format"
      :depth="depth"
      :template="template"
      :enabled-agents="enabledAgents"
      :running="running"
      @update:topic="topic = $event"
      @update:kb-id="kbId = $event"
      @update:format="format = $event"
      @update:depth="depth = $event"
      @pick-template="pickTemplate"
      @toggle-agent="toggleAgent"
      @run="run"
      @stop="stopRun"
    />

    <div class="grid">
      <!-- 主列：错误 / 时间线 / 报告 -->
      <div class="main-col">
        <AgentRunPanel
          :show="showTimeline"
          :run-error="runError"
          :running="running"
          :parallel-executed="!!task?.parallelExecuted"
          :branch-triggered="!!task?.branchTriggered"
          :steps="sortedSteps"
          :dag-nodes="dagNodes"
          :dag-edges="dagEdges"
        />

        <div
          v-if="task?.report"
          class="card"
        >
          <div class="report-head">
            <h3 class="card-title">
              <el-icon
                :size="14"
                class="title-ico"
              >
                <Document />
              </el-icon>
              {{ t("page.agent.researchResult") }}
            </h3>
            <div class="report-actions">
              <template v-if="editing">
                <el-button
                  size="small"
                  :icon="Close"
                  @click="editing = false"
                >
                  {{ t("common.cancel") }}
                </el-button>
                <el-button
                  type="primary"
                  size="small"
                  :loading="saving"
                  @click="saveEdit"
                >
                  {{ t("common.save") }}
                </el-button>
              </template>
              <template v-else>
                <el-button
                  size="small"
                  @click="copyText(task.report, 'report')"
                >
                  <el-icon
                    v-if="copied === 'report'"
                  >
                    <Check />
                  </el-icon>
                  <el-icon
                    v-else
                  >
                    <CopyDocument />
                  </el-icon>
                  {{ t("common.copy") }}
                </el-button>
                <el-button
                  v-if="canEditReport"
                  size="small"
                  :icon="EditPen"
                  @click="startEdit"
                >
                  {{ t("common.edit") }}
                </el-button>
                <el-button
                  v-if="canEditReport"
                  size="small"
                  :icon="Share"
                  @click="openShare"
                >
                  {{ t("page.agent.shareSettings") }}
                </el-button>
                <el-dropdown @command="doExport">
                  <el-button
                    type="primary"
                    size="small"
                    :icon="Download"
                  >
                    {{ t("page.agent.export") }}
                  </el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item
                        v-for="it in exportItems(t)"
                        :key="it.value"
                        :command="it.value"
                      >
                        {{ it.label }}
                      </el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </template>
            </div>
          </div>

          <el-tabs
            v-if="!editing && versions.length > 0"
            class="report-tabs"
            :model-value="activeTab"
            @tab-change="onTabChange"
          >
            <el-tab-pane
              :label="t('page.agent.report')"
              name="report"
            />
            <el-tab-pane
              :label="`${t('page.agent.versions')} (${versions.length})`"
              name="versions"
            />
            <el-tab-pane
              :label="`${t('page.agent.comments')} (${task.comments?.length ?? 0})`"
              name="comments"
            />
          </el-tabs>

          <textarea
            v-if="editing"
            v-model="editText"
            rows="24"
            class="edit-area"
          />
          <AgentVersionsPanel
            v-else-if="activeTab === 'versions'"
            :versions="versions"
            :current-report="task.report ?? ''"
            :can-edit="canEditReport"
            :restore-busy="restoreBusy"
            @restore="restore"
          />
          <AgentCommentsPanel
            v-else-if="activeTab === 'comments'"
            :task-id="task.id"
            :citations="task.citations"
            :task-user-id="task.userId"
            :my-user-id="myUserId"
            :can-manage="canManageTeam"
          />
          <!-- 报告正文（markdown + [n] 引用 chip） -->
          <div
            v-else
            class="report md"
            @click="onReportClick"
            v-html="reportHtml"
          />
        </div>

        <div
          v-else-if="!showTimeline"
          class="card idle"
        >
          <span class="idle-ava">
            <el-icon :size="22">
              <MagicStick />
            </el-icon>
          </span>
          <p class="idle-title">
            {{ t("page.agent.enterATopicToStartAn") }}
          </p>
          <p class="idle-sub">
            {{ t("page.agent.multipleAgentsCollaborateToPlanSearch") }}
          </p>
        </div>
      </div>

      <!-- 侧列：历史 + 引用 -->
      <div class="side-col">
        <AgentSideColumn
          :history="history"
          :active-task-id="task?.id ?? null"
          :citations="task?.citations ?? []"
          :highlight-n="highlightN"
          :duration-text="durationText"
          @select="loadTask"
        />
      </div>
    </div>

    <AgentShareDialog
      v-model:open="shareOpen"
      :share-url="shareUrl"
      :share-cfg="shareCfg"
      :copied="copied === 'share'"
      :share-enabled="shareEnabled"
      :share-days="shareDays"
      :share-password="sharePassword"
      :share-max-views="shareMaxViews"
      :share-saving="shareSaving"
      @update:share-enabled="shareEnabled = $event"
      @update:share-days="shareDays = $event"
      @update:share-password="sharePassword = $event"
      @update:share-max-views="shareMaxViews = $event"
      @copy="copyText(shareUrl, 'share')"
      @save="saveShare"
    />
  </div>
</template>
