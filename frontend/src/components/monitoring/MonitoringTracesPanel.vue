<script setup lang="ts">
// 监控页「追踪 + 错误环」两张卡（P1-5：从 MonitoringView 拆出，纯展示；
// 展开状态、span 拉取与格式化由父级 useMonitoringView 持有并传入）。
import { useTranslation } from "i18next-vue";
import { WarningFilled, List, ArrowDown, Clock } from "@element-plus/icons-vue";
import type { MonitoringData, TraceSpan } from "@/api/admin";

const { t } = useTranslation();

defineProps<{
  traces: MonitoringData["traces"];
  errors: MonitoringData["errors"];
  expandedTrace: string | null;
  traceSpans: TraceSpan[] | null;
  traceError?: string | null;
  fmtMs: (ms: number | null | undefined) => string;
  kindCls: (kind: string) => string;
}>();
const emit = defineEmits<{ openTrace: [traceId: string] }>();
</script>

<template>
  <!-- 追踪 -->
  <div class="card">
    <div class="card-head">
      <h3 class="card-title">
        <el-icon
          :size="14"
          class="title-ico"
        >
          <List />
        </el-icon>
        {{ t("page.monitoring.recentTraces") }}
      </h3>
      <span class="muted-cell">{{ t("page.monitoring.clickToExpandTheSpanTree") }}</span>
    </div>
    <p
      v-if="traces.length === 0"
      class="empty-hint"
    >
      {{ t("page.monitoring.noTracesRecorded") }}
    </p>
    <div
      v-else
      class="traces"
    >
      <div
        v-for="tr in traces"
        :key="tr.traceId"
        class="trace"
      >
        <button
          type="button"
          class="trace-row"
          @click="emit('openTrace', tr.traceId)"
        >
          <span
            class="badge"
            :class="tr.status === 'ok' ? 'ok' : 'bad'"
          >{{ tr.status === "ok" ? "OK" : "ERR" }}</span>
          <span class="trace-name">{{ tr.name }}</span>
          <span class="trace-time">{{ new Date(tr.start).toLocaleTimeString() }}</span>
          <span class="trace-dur">{{ fmtMs(tr.durationMs) }}</span>
          <el-icon
            :size="14"
            class="chev"
            :class="{ open: expandedTrace === tr.traceId }"
          >
            <ArrowDown />
          </el-icon>
        </button>
        <div
          v-if="expandedTrace === tr.traceId"
          class="spans"
        >
          <p class="trace-id">
            {{ t("page.monitoring.traceId") }}: {{ tr.traceId }}
          </p>
          <div
            v-if="traceSpans === null"
            class="sk span-sk"
          />
          <p
            v-else-if="traceError"
            class="err-text"
            role="alert"
          >
            {{ traceError }}
          </p>
          <p
            v-else-if="traceSpans.length === 0"
            class="empty-hint"
          >
            {{ t("page.monitoring.noDataYet") }}
          </p>
          <ul
            v-else
            class="span-list"
          >
            <li
              v-for="sp in traceSpans"
              :key="sp.spanId"
              class="span-row"
            >
              <span
                class="kind"
                :class="kindCls(sp.kind)"
              >{{ sp.kind }}</span>
              <span class="span-name">{{ sp.name }}</span>
              <span
                v-if="sp.status !== 'ok'"
                class="err-text"
              >ERR</span>
              <span class="span-dur">{{ fmtMs(sp.durationMs) }}</span>
            </li>
          </ul>
        </div>
      </div>
    </div>
  </div>

  <!-- 错误环 -->
  <div class="card">
    <h3 class="card-title">
      <el-icon
        :size="14"
        class="title-ico"
      >
        <WarningFilled />
      </el-icon>
      {{ t("page.monitoring.recentErrors") }}
    </h3>
    <p
      v-if="errors.length === 0"
      class="empty-hint"
    >
      {{ t("page.monitoring.noErrorsRecorded") }}
    </p>
    <div
      v-else
      class="err-list"
    >
      <div
        v-for="e in errors"
        :key="e.id"
        class="err-item"
      >
        <el-icon
          :size="13"
          class="err-ico"
        >
          <WarningFilled />
        </el-icon>
        <div class="err-body">
          <p class="err-msg">
            {{ e.message }}
          </p>
          <p class="err-meta">
            {{ e.source }} · <el-icon
              :size="9"
              style="vertical-align: -1px"
            >
              <Clock />
            </el-icon> {{ new Date(e.createdAt).toLocaleTimeString() }}
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.card { padding: 20px; border-radius: var(--radius-lg); }
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.title-ico {
  color: hsl(var(--primary));
}
.badge { justify-content: center; font-weight: 500; }
.badge.ok { background: hsl(var(--positive) / 0.12); color: hsl(var(--positive-text)); }
.badge.bad { background: hsl(var(--destructive) / 0.12); color: hsl(var(--destructive)); }
.badge.muted { background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); }
.sk { height: 64px; border-radius: var(--radius-sm); }
.sk.span-sk {
  height: 64px;
  border-radius: var(--radius-sm);
}
.empty-hint {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: hsl(var(--muted-foreground));
}
.muted-cell {
  font-size: 12px;
  color: hsl(var(--muted-foreground));
}
.err-text { color: hsl(var(--destructive)); }
.traces {
  display: grid;
  gap: 4px;
}
.trace {
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius-sm);
}
.trace-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  cursor: pointer;
  font: inherit;
  text-align: left;
}
.trace-row:hover {
  background: hsl(var(--accent) / 0.4);
}
.trace-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
}
.trace-time {
  flex-shrink: 0;
  font-size: 12px;
  color: hsl(var(--muted-foreground));
}
.trace-dur {
  flex-shrink: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: hsl(var(--muted-foreground));
}
.chev {
  flex-shrink: 0;
  color: hsl(var(--muted-foreground));
  transition: transform 0.2s;
}
.chev.open {
  transform: rotate(180deg);
}
.spans {
  padding: 8px 12px;
  border-top: 1px solid hsl(var(--border));
}
.trace-id {
  margin: 0 0 4px;
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: hsl(var(--muted-foreground));
}
.span-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 2px;
}
.span-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
}
.span-row:hover {
  background: hsl(var(--accent) / 0.4);
}
.kind {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  text-transform: uppercase;
}
.k-api { background: hsl(var(--primary) / 0.1); color: hsl(var(--primary)); }
.k-rag { background: hsl(var(--tint-sky) / 0.1); color: hsl(var(--tint-sky)); }
.k-llm { background: hsl(var(--tint-violet) / 0.1); color: hsl(var(--tint-violet)); }
.k-doc { background: hsl(var(--tint-emerald) / 0.1); color: hsl(var(--tint-emerald)); }
.k-agent { background: hsl(var(--warning-bright) / 0.1); color: hsl(var(--warning-bright)); }
.k-other { background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); }
.span-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, monospace);
}
.span-dur {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  color: hsl(var(--muted-foreground));
}
.err-list {
  display: grid;
  gap: 4px;
}
.err-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid hsl(var(--border) / 0.6);
  border-radius: var(--radius-sm);
}
.err-ico {
  flex-shrink: 0;
  margin-top: 2px;
  color: hsl(var(--destructive));
}
.err-msg {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
}
.err-meta {
  margin: 0;
  font-size: 11px;
  color: hsl(var(--muted-foreground));
}
</style>
