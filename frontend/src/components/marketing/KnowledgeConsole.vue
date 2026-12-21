<script setup lang="ts">
// 首页实时演示台（V5）：模拟登录后工作台的窗口壳（侧边栏/顶栏）+ 四个脚本化
// 场景（仪表盘数字滚动 / 知识库逐个就绪 / 问答流式打字 / Agent 步进）。进入
// 视口自动播放一次，右上角「重新演示」重播；prefers-reduced-motion 下直达终态。
// 纯展示，无 API 调用（契约：不请求任何 /api；文案复用 page.hero / page.dashboard
// / page.chat / page.agent / page.app-shell 键）。P1-5：场景状态/时间轴拆到
// ./useKnowledgeConsole（composable），模板只做绑定。
import { ref } from "vue";
import {
  TrendCharts, MagicStick, Search, ArrowDown, Bell, Plus, Check, RefreshRight,
  Loading, Document, ChatLineRound,
} from "@element-plus/icons-vue";
import { useKnowledgeConsole } from "./useKnowledgeConsole";
import KnowledgeConsoleSidebar from "./KnowledgeConsoleSidebar.vue";
import KnowledgeConsoleChatScene from "./KnowledgeConsoleChatScene.vue";

const rootEl = ref<HTMLElement | null>(null);
const {
  t, scene, runId, selectScene, replay, SCENES, INERT_ITEMS, activeLabelKey,
  dashProgress, tasksShown, dashStats, kbReady, allReady, kbNames,
  chatInput, chatPhase, typedAnswer, chatDone, chatSources, chatQuestion,
  agentStates, reportReady, agentRunning, agentSteps, agentTopic,
} = useKnowledgeConsole(rootEl);
</script>

<template>
  <div
    ref="rootEl"
    class="console"
  >
    <!-- 窗口标题栏 -->
    <div class="titlebar">
      <span class="dot red" />
      <span class="dot yellow" />
      <span class="dot green" />
      <span class="tb-label">
        KnowledgeAI · {{ t("page.hero.liveDemo") }}
        <span
          aria-hidden
          class="pulse-wrap"
        >
          <span class="pulse-ring" />
          <span class="pulse-dot" />
        </span>
      </span>
      <button
        type="button"
        class="replay"
        @click="replay"
      >
        <el-icon :size="11">
          <RefreshRight />
        </el-icon>
        {{ t("page.hero.replay") }}
      </button>
    </div>

    <div class="frame">
      <!-- 侧边栏（同登录后 AppShell 信息架构） -->
      <KnowledgeConsoleSidebar
        :scene="scene"
        :scenes="SCENES"
        :inert-items="INERT_ITEMS"
        @select="selectScene"
      />

      <div class="stage-col">
        <!-- 顶栏 -->
        <div class="topbar">
          <span class="page-label">{{ t(activeLabelKey) }}</span>
          <div class="topbar-right">
            <span class="fake-search">
              <el-icon :size="11">
                <Search />
              </el-icon>
              {{ t("page.app-shell.search") }}
              <span class="kbd">⌘K</span>
            </span>
            <span class="bell-wrap">
              <el-icon
                :size="13"
                class="bell"
              >
                <Bell />
              </el-icon>
              <span class="bell-dot" />
            </span>
            <span class="user-chip">
              <span class="user-ava">{{ t("page.hero.demoAccount").slice(0, 1) }}</span>
              <span class="user-name">{{ t("page.hero.demoAccount") }}</span>
              <el-icon
                :size="11"
                class="ws-arrow"
              >
                <ArrowDown />
              </el-icon>
            </span>
          </div>
        </div>

        <!-- 场景区（runId 变化重挂载 → 动画从头播放） -->
        <div
          :key="`${scene}-${runId}`"
          class="stage"
        >
          <!-- 仪表盘 -->
          <div
            v-if="scene === 'dashboard'"
            class="scene"
          >
            <div class="sc-head">
              <div>
                <div class="sc-title">
                  {{ t("page.dashboard.welcomeBack", { name: t("page.hero.demoAccount") }) }} 👋
                </div>
                <div class="sc-sub">
                  {{ t("page.dashboard.stayOnTopOfYourKnowledge") }}
                </div>
              </div>
              <div class="sc-actions">
                <span class="ghost-chip">
                  <el-icon :size="10"><Plus /></el-icon>
                  {{ t("page.dashboard.newKnowledgeBase") }}
                </span>
                <span class="grad-chip">
                  <el-icon :size="10"><MagicStick /></el-icon>
                  {{ t("page.dashboard.startQAndA") }}
                </span>
              </div>
            </div>
            <div class="mini-stats">
              <div
                v-for="stat in dashStats"
                :key="stat.label"
                class="mini-stat"
              >
                <span class="chip">{{ stat.chip }}</span>
                <div class="mini-val">
                  {{ stat.target < 0 ? "∞" : Math.round(stat.target * dashProgress) }}
                </div>
                <div class="mini-label">
                  {{ stat.label }}
                </div>
              </div>
            </div>
            <div class="task-card">
              <div class="task-head">
                <el-icon
                  :size="13"
                  class="title-ico"
                >
                  <MagicStick />
                </el-icon>
                {{ t("page.dashboard.agentTasks") }}
                <span class="task-head-sub">{{ t("page.dashboard.all") }}</span>
              </div>
              <div class="task-list">
                <div
                  v-for="index in 2"
                  :key="index"
                  class="task-row"
                  :class="{ show: tasksShown >= index }"
                >
                  <el-icon
                    :size="13"
                    class="muted"
                  >
                    <ChatLineRound />
                  </el-icon>
                  <span class="task-topic">{{ t("page.agent.n2026AiEngineerJobMarket") }}</span>
                  <span class="task-bar"><span class="task-bar-fill" /></span>
                  <span class="badge ok">{{ t("page.dashboard.done") }}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- 知识库 -->
          <div
            v-else-if="scene === 'kb'"
            class="scene"
          >
            <div class="sc-head">
              <div>
                <div class="sc-title">
                  {{ t("page.kb.title") }}
                </div>
                <div class="sc-sub">
                  {{ t("page.kb.subtitle", { count: 41 }) }}
                </div>
              </div>
              <span class="grad-chip">
                <el-icon :size="10"><Plus /></el-icon>
                {{ t("page.dashboard.newKnowledgeBase") }}
              </span>
            </div>
            <div class="kb-grid">
              <div
                v-for="(name, index) in kbNames"
                :key="name"
                class="kb-card"
              >
                <span class="kb-ava">{{ name.slice(0, 1).toUpperCase() }}</span>
                <div class="kb-name">
                  {{ name }}
                </div>
                <div class="kb-desc">
                  {{ t("page.kb.noDesc") }}
                </div>
                <div class="kb-meta">
                  <span
                    class="kb-stats"
                    :class="{ show: kbReady[index] }"
                  >
                    <el-icon :size="11"><Document /></el-icon>
                    {{ t("page.kb.docs", { count: 1 }) }}
                    <el-icon :size="11"><ChatLineRound /></el-icon>
                    {{ t("page.kb.chunks", { count: 128 }) }}
                  </span>
                  <span class="kb-status">
                    <span
                      v-if="kbReady[index]"
                      class="badge ok"
                    >{{ t("page.kb.ready") }}</span>
                    <span
                      v-else
                      class="badge warn"
                    >
                      <el-icon
                        :size="10"
                        class="is-loading"
                      ><Loading /></el-icon>
                      {{ t("page.kb.processing") }}
                    </span>
                  </span>
                </div>
              </div>
            </div>
            <div
              class="kb-done"
              :class="{ show: allReady }"
            >
              <span class="badge ok big">
                <el-icon :size="11"><Check /></el-icon>
                {{ t("page.hero.parseChunkAndVectorize") }} · {{ t("page.hero.n3Documents128Chunks") }}
              </span>
            </div>
          </div>

          <!-- 问答 -->
          <KnowledgeConsoleChatScene
            v-else-if="scene === 'chat'"
            :chat-phase="chatPhase"
            :chat-input="chatInput"
            :typed-answer="typedAnswer"
            :chat-done="chatDone"
            :chat-sources="chatSources"
            :chat-question="chatQuestion"
          />

          <!-- Agent -->
          <div
            v-else
            class="scene"
          >
            <div>
              <div class="sc-title with-ico">
                <el-icon
                  :size="14"
                  class="title-ico"
                >
                  <MagicStick />
                </el-icon>
                {{ t("page.agent.agentResearch") }}
              </div>
              <div class="sc-sub">
                {{ t("page.agent.multipleAgentsCollaboratePlanRetrieve") }}
              </div>
            </div>
            <div class="agent-input">
              <span class="agent-topic">{{ agentTopic }}</span>
              <span
                class="agent-run"
                :class="{ running: agentRunning }"
              >
                <el-icon
                  v-if="agentRunning"
                  :size="11"
                  class="is-loading"
                ><Loading /></el-icon>
                <el-icon
                  v-else
                  :size="11"
                ><MagicStick /></el-icon>
                {{ agentRunning ? t("page.agent.researching") : t("page.agent.startResearch") }}
              </span>
            </div>
            <div class="agent-steps">
              <div class="steps-head">
                <el-icon
                  :size="13"
                  class="title-ico"
                >
                  <TrendCharts />
                </el-icon>
                {{ t("page.agent.execution") }}
              </div>
              <div class="step-list">
                <div
                  v-for="(step, index) in agentSteps"
                  :key="step"
                  class="step-row"
                >
                  <span
                    class="step-dot"
                    :class="{ done: agentStates[index] === 2, running: agentStates[index] === 1 }"
                  >
                    <el-icon
                      v-if="agentStates[index] === 2"
                      :size="10"
                    ><Check /></el-icon>
                    <el-icon
                      v-else-if="agentStates[index] === 1"
                      :size="10"
                      class="is-loading"
                    ><Loading /></el-icon>
                    <template v-else>{{ index + 1 }}</template>
                  </span>
                  <span class="step-name">{{ step }}</span>
                  <span
                    class="step-state"
                    :class="{ ok: agentStates[index] === 2 }"
                  >
                    {{ agentStates[index] === 2 ? t("page.agent.done") : agentStates[index] === 1 ? t("page.agent.running") : "" }}
                  </span>
                </div>
              </div>
            </div>
            <div
              class="agent-done"
              :class="{ show: reportReady }"
            >
              <el-icon
                :size="14"
                class="ok-text"
              >
                <Document />
              </el-icon>
              <span class="ok-text agent-done-text">{{ t("page.hero.researchReportReady1240Words") }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../styles/knowledge-console.css"></style>
