<script setup lang="ts">
// 可观测看板（V5）：请求 SLI 四卡 + QPS 分钟级曲线（UsageChart 复用）+ 队列快照表
// + LLM 用量/成本按模型表 + RAG/文档/Agent 三卡 + 追踪列表（展开拉取 span 树）+
// 错误环。owner/admin。面板 15s 自动刷新（仅页面可见时），手动刷新仍可用。
// 数据/派生/轮询在 ./monitoring/useMonitoringView。
import {
  MagicStick, Odometer, RefreshRight, Collection, Document,
} from "@element-plus/icons-vue";
import UsageChart from "@/components/UsageChart.vue";
import MonitoringTracesPanel from "@/components/monitoring/MonitoringTracesPanel.vue";
import { useMonitoringView } from "./monitoring/useMonitoringView";

const {
  t, data, loading, expandedTrace, traceSpans, refreshError, traceError, refresh, openTrace,
  fmtMs, fmtUptime, fmtUsd, qpsSeries, qpsLabels, llmTotalCost, statCards,
  kindCls,
} = useMonitoringView();
</script>

<template>
  <div class="mon-page">
    <template v-if="loading || !data">
      <div class="sk" />
      <div class="sk tall" />
      <div class="sk taller" />
    </template>

    <template v-else>
      <div class="head">
        <div>
          <h1>{{ t("page.monitoring.observability") }}</h1>
          <p class="sub">
            {{ t("page.monitoring.appMonitoringAndCoreSlis") }} · {{ t("page.monitoring.uptime") }} {{ fmtUptime(data.uptimeMs) }}
          </p>
        </div>
        <el-button
          :icon="RefreshRight"
          @click="refresh"
        >
          {{ t("page.monitoring.refresh") }}
        </el-button>
      </div>

      <p
        v-if="refreshError"
        class="action-error"
        role="alert"
      >
        {{ refreshError }}
      </p>

      <!-- SLI 卡 -->
      <div class="cards">
        <div
          v-for="c in statCards"
          :key="c.label"
          class="stat"
        >
          <div class="stat-label">
            {{ c.label }}
          </div>
          <p class="stat-value">
            {{ c.value }}
          </p>
          <p class="stat-sub">
            {{ c.sub }}
          </p>
        </div>
      </div>

      <!-- QPS -->
      <div class="card">
        <div class="card-head">
          <h3 class="card-title">
            {{ t("page.monitoring.requestTrendPerMinute") }}
          </h3>
          <span class="badge muted">{{ t("page.monitoring.reqMin") }}</span>
        </div>
        <UsageChart
          :data="qpsSeries.length >= 2 ? qpsSeries : [0, 0]"
          :labels="qpsLabels"
        />
      </div>

      <!-- 队列 -->
      <div class="card">
        <div class="card-head">
          <h3 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <Collection />
            </el-icon>
            {{ t("page.monitoring.jobQueues") }}
          </h3>
          <span
            class="badge"
            :class="data.queue.available ? 'muted' : 'bad'"
          >{{ data.queue.mode === "redis" ? t("page.monitoring.redisQueues") : t("page.monitoring.inMemoryQueue") }}</span>
        </div>
        <p
          v-if="!data.queue.available"
          class="empty-hint"
        >
          {{ t("page.monitoring.queueStatusUnavailable") }}
        </p>
        <p
          v-else-if="data.queue.queues.length === 0"
          class="empty-hint"
        >
          {{ t("page.monitoring.noDataYet") }}
        </p>
        <div
          v-else
          class="tbl-wrap"
        >
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t("page.monitoring.queue") }}</th>
                <th>{{ t("page.monitoring.concurrency") }}</th>
                <th>{{ t("page.monitoring.waiting") }}</th>
                <th>{{ t("page.monitoring.active") }}</th>
                <th>{{ t("page.monitoring.delayedRetry") }}</th>
                <th>{{ t("page.monitoring.completed") }}</th>
                <th>{{ t("page.monitoring.failed") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="q in data.queue.queues"
                :key="q.name"
              >
                <td class="mono-cell">
                  {{ q.name }}
                </td>
                <td class="num">
                  {{ q.concurrency }}
                </td>
                <td class="num">
                  {{ q.counts.waiting }}
                </td>
                <td class="num">
                  {{ q.counts.active }}
                </td>
                <td class="num">
                  {{ q.counts.delayed }}
                </td>
                <td class="num ok-text">
                  {{ q.counts.completed }}
                </td>
                <td class="num err-text">
                  {{ q.counts.failed }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- LLM -->
      <div class="card">
        <div class="card-head">
          <h3 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <MagicStick />
            </el-icon>
            {{ t("page.monitoring.llmCallMonitor") }}
          </h3>
          <div class="llm-sum">
            <span>{{ t("page.monitoring.totalTokens") }}: <b class="num">{{ data.llm.totalTokens.toLocaleString() }}</b></span>
            <span>{{ t("page.monitoring.totalCost") }}: <b class="num">{{ fmtUsd(data.llm.costUsd) }}</b></span>
            <span>{{ t("page.monitoring.avgLatency") }}: <b class="num">{{ fmtMs(data.llm.latency.avgMs) }}</b></span>
          </div>
        </div>
        <p
          v-if="data.llm.byModel.length === 0"
          class="empty-hint"
        >
          {{ t("page.monitoring.noDataYet") }}
        </p>
        <div
          v-else
          class="tbl-wrap"
        >
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t("page.monitoring.model") }}</th>
                <th>{{ t("page.monitoring.callCount") }}</th>
                <th>{{ t("page.monitoring.tokens") }}</th>
                <th>{{ t("page.monitoring.costUsd") }}</th>
                <th>{{ t("page.monitoring.avgLatency") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="m in data.llm.byModel"
                :key="m.model"
              >
                <td class="mono-cell">
                  {{ m.model }}<span
                    v-if="m.errors > 0"
                    class="err-text"
                  >({{ m.errors }} err)</span>
                </td>
                <td class="num">
                  {{ m.calls }}
                </td>
                <td class="num">
                  {{ m.tokens.toLocaleString() }}
                </td>
                <td class="num">
                  {{ fmtUsd(m.costUsd) }}
                </td>
                <td class="num">
                  {{ fmtMs(m.avgMs) }}
                </td>
              </tr>
              <tr class="total-row">
                <td>{{ t("page.monitoring.totalCost") }}</td>
                <td class="num">
                  {{ data.llm.calls }}
                </td>
                <td class="num">
                  {{ data.llm.totalTokens.toLocaleString() }}
                </td>
                <td class="num">
                  {{ fmtUsd(llmTotalCost) }}
                </td>
                <td class="num">
                  {{ fmtMs(data.llm.latency.avgMs) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- RAG / 文档 / Agent -->
      <div class="trio">
        <div class="card">
          <h3 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <Odometer />
            </el-icon>
            {{ t("page.monitoring.ragRetrieval") }}
          </h3>
          <p class="kv">
            <span>{{ t("page.monitoring.calls") }}</span><span class="num">{{ data.rag.calls }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.avgLatency") }}</span><span class="num">{{ fmtMs(data.rag.latency.avgMs) }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.latencyP95") }}</span><span class="num">{{ fmtMs(data.rag.latency.p95) }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.failed") }}</span><span class="num err-text">{{ data.rag.errors }}</span>
          </p>
        </div>
        <div class="card">
          <h3 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <Document />
            </el-icon>
            {{ t("page.monitoring.documentProcessing") }}
          </h3>
          <p class="kv">
            <span>{{ t("page.monitoring.calls") }}</span><span class="num">{{ data.doc.calls }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.avg") }}</span><span class="num">{{ fmtMs(data.doc.avgMs) }}</span>
          </p>
          <p class="kv">
            <span>OK</span><span class="num ok-text">{{ data.doc.ok }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.failed") }}</span><span class="num err-text">{{ data.doc.failed }}</span>
          </p>
        </div>
        <div class="card">
          <h3 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <MagicStick />
            </el-icon>
            {{ t("page.monitoring.agentResearch") }}
          </h3>
          <p class="kv">
            <span>{{ t("page.monitoring.calls") }}</span><span class="num">{{ data.agent.runs }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.avg") }}</span><span class="num">{{ fmtMs(data.agent.avgMs) }}</span>
          </p>
          <p class="kv">
            <span>OK</span><span class="num ok-text">{{ data.agent.ok }}</span>
          </p>
          <p class="kv">
            <span>{{ t("page.monitoring.failed") }}</span><span class="num err-text">{{ data.agent.failed }}</span>
          </p>
        </div>
      </div>

      <!-- 追踪 + 错误环（拆为子组件，展开状态/拉取仍在父级 useMonitoringView） -->
      <MonitoringTracesPanel
        :traces="data.traces"
        :errors="data.errors"
        :expanded-trace="expandedTrace"
        :trace-spans="traceSpans"
        :trace-error="traceError"
        :fmt-ms="fmtMs"
        :kind-cls="kindCls"
        @open-trace="openTrace"
      />
    </template>
  </div>
</template>

<style scoped src="../styles/monitoring-view.css"></style>
