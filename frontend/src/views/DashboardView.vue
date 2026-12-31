<script setup lang="ts">
// 工作台（V2）：4 统计卡 + 用量趋势 + Agent 任务（角色可见）+ 最近问答。
// 5 个 API 并发拉取（契约冻结）。数据/派生在 ./dashboard/useDashboardView。
import { ArrowRight, Check, Loading, Plus } from "@element-plus/icons-vue";
import UsageChart from "@/components/UsageChart.vue";
import { useDashboardView } from "./dashboard/useDashboardView";

const {
  t, loading, user, tasks, stats, planLabel, canSeeAgent, trend, chartData, chartLabels,
  taskProgress, taskStepLabel, recentQA,
} = useDashboardView();
</script>

<template>
  <div class="wrap">
    <div class="welcome">
      <div class="welcome-copy">
        <div class="welcome-plan">
          <span class="welcome-plan-dot" />
          {{ planLabel }}
        </div>
        <h2>
          <template v-if="loading">
            <span
              class="sk"
              style="width: 192px; height: 28px"
            />
          </template>
          <template v-else>
            {{ t("page.dashboard.welcomeBack", { name: user?.name ?? t("page.dashboard.users") }) }}
          </template>
        </h2>
        <p class="sub">
          {{ t("page.dashboard.stayOnTopOfYourKnowledge") }}
        </p>
      </div>
      <div class="welcome-actions">
        <a
          href="/knowledge-base"
          class="btn outline"
        >
          <el-icon :size="14"><Plus /></el-icon>
          {{ t("page.dashboard.newKnowledgeBase") }}
        </a>
        <a
          href="/chat"
          class="btn primary"
        >
          {{ t("page.dashboard.startQAndA") }}
          <el-icon :size="14"><ArrowRight /></el-icon>
        </a>
      </div>
    </div>

    <div class="stats">
      <div
        v-for="s in stats"
        :key="s.label"
        class="card stat"
      >
        <div class="stat-head">
          <span class="stat-label">{{ s.label }}</span>
          <span class="stat-icon">
            <el-icon :size="16"><component :is="s.icon" /></el-icon>
          </span>
        </div>
        <div class="stat-value-row">
          <span
            v-if="loading"
            class="sk"
            style="width: 64px; height: 32px"
          />
          <span
            v-else
            class="stat-value"
          >{{ s.value }}</span>
          <span class="stat-sub">{{ s.sub }}</span>
        </div>
        <div class="stat-foot">
          <span
            v-if="s.trend"
            class="stat-trend up"
          >{{ s.trend }}</span>
        </div>
      </div>
    </div>

    <div class="grid3">
      <div
        class="card"
        :class="canSeeAgent ? 'span2' : 'span3'"
      >
        <div class="card-head between">
          <h3>{{ t("page.dashboard.usageTrend") }}</h3>
          <div class="chart-meta">
            <span class="chart-dot">{{ t("page.dashboard.dailyQAndA") }}</span>
            <span class="badge success">{{ t("page.dashboard.lastDays", { days: trend.length || 14 }) }}</span>
          </div>
        </div>
        <div class="card-body">
          <div
            v-if="loading"
            class="sk"
            style="height: 220px"
          />
          <UsageChart
            v-else
            :data="chartData"
            :labels="chartLabels"
          />
        </div>
      </div>

      <div
        v-if="canSeeAgent"
        class="card"
      >
        <div class="card-head between">
          <h3>{{ t("page.dashboard.agentTasks") }}</h3>
          <router-link
            to="/agent/tasks"
            class="more-link"
          >{{ t("page.dashboard.all") }} →</router-link>
        </div>
        <div class="card-body">
          <template v-if="loading">
            <div
              class="sk"
              style="height: 64px; margin-bottom: 12px"
            />
            <div
              class="sk"
              style="height: 64px"
            />
          </template>
          <div
            v-else-if="tasks.length === 0"
            class="empty"
          >
            <p>{{ t("page.dashboard.noAgentTasks") }}</p>
            <a
              href="/agent"
              class="btn outline small"
            >{{ t("page.dashboard.startResearch") }}</a>
          </div>
          <div
            v-for="task in tasks.slice(0, 5)"
            :key="task.id"
            class="task"
          >
            <div class="task-head">
              <span class="task-topic">{{ task.topic }}</span>
              <span
                v-if="task.status === 'running'"
                class="badge running"
              >
                <el-icon
                  :size="11"
                  class="spin"
                ><Loading /></el-icon> {{ taskStepLabel(task) }}
              </span>
              <span
                v-else-if="task.status === 'failed'"
                class="badge failed"
              >{{ taskStepLabel(task) }}</span>
              <span
                v-else
                class="badge success"
              ><el-icon :size="11"><Check /></el-icon> {{ taskStepLabel(task) }}</span>
            </div>
            <div class="task-bar">
              <div
                class="task-bar-fill"
                :class="{ gradient: task.status === 'running' }"
                :style="{ width: taskProgress(task) + '%' }"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head between">
        <h3>{{ t("page.dashboard.recentQAndA") }}</h3>
        <a
          href="/chat"
          class="more-link"
        >{{ t("page.dashboard.viewAll") }} →</a>
      </div>
      <div class="card-body recent">
        <template v-if="loading">
          <div
            class="sk"
            style="height: 48px; margin-bottom: 8px"
          />
          <div
            class="sk"
            style="height: 48px; margin-bottom: 8px"
          />
          <div
            class="sk"
            style="height: 48px"
          />
        </template>
        <div
          v-else-if="recentQA.length === 0"
          class="empty"
        >
          <p>{{ t("page.dashboard.noQAndAYet") }}</p>
          <a
            href="/chat"
            class="btn outline small"
          >{{ t("page.dashboard.startQAndA") }}</a>
        </div>
        <a
          v-for="qa in recentQA"
          :key="qa.id"
          :href="`/chat?conv=${qa.id}&kb=${qa.kbId}`"
          class="recent-row"
        >
          <span class="recent-avatar">{{ (user?.name ?? "U").charAt(0) }}</span>
          <span class="recent-main">
            <span class="recent-q">{{ qa.q }}</span>
            <span class="recent-meta">
              <span class="badge outline">{{ qa.kb }}</span>
              <span>{{ qa.time }}</span>
            </span>
          </span>
          <span class="recent-arrow">→</span>
        </a>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/dashboard-view.css"></style>
