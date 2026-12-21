// 可观测看板的数据加载 + 15s 自动刷新 + 派生（P1-5：从 MonitoringView.vue 拆出的
// composable）。仅页面可见时刷新（后台标签页不打接口）；追踪展开时按需拉 span 树。
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import { formatMoney, formatPercent } from "@kai/shared/format";
import { fetchMonitoring, fetchTrace, type MonitoringData, type TraceSpan } from "@/api/admin";
import { errorMessage } from "@/api/client";

export function useMonitoringView() {
  const { t, i18next } = useTranslation();

  const data = ref<MonitoringData | null>(null);
  const loading = ref(true);
  const expandedTrace = ref<string | null>(null);
  const traceSpans = ref<TraceSpan[] | null>(null);
  /** 刷新失败提示（下次成功即清除；在页头展示，不再静默） */
  const refreshError = ref<string | null>(null);
  /** 单条追踪 span 拉取失败提示（切换追踪时清除） */
  const traceError = ref<string | null>(null);

  async function refresh() {
    try {
      const d = await fetchMonitoring();
      if (d?.requests && d?.llm && d?.queue) data.value = d;
      refreshError.value = null;
    } catch (e) {
      refreshError.value = errorMessage(e, t("common.requestFailed"));
    } finally {
      loading.value = false;
    }
  }

  /** 自动刷新间隔：监控面板看的是「当下」，手动刷新容易看到过期数据 */
  const AUTO_REFRESH_MS = 15_000;
  let timer: ReturnType<typeof setInterval> | null = null;
  const lastRefreshedAt = ref<number>(0);

  async function tick() {
    // 后台标签页不刷新：既省接口也不打扰限流
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    await refresh();
    lastRefreshedAt.value = Date.now();
  }

  onMounted(() => {
    void tick();
    timer = setInterval(() => void tick(), AUTO_REFRESH_MS);
  });

  onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
    timer = null;
  });

  async function openTrace(traceId: string) {
    traceError.value = null;
    if (expandedTrace.value === traceId) {
      expandedTrace.value = null;
      traceSpans.value = null;
      return;
    }
    expandedTrace.value = traceId;
    traceSpans.value = null;
    try {
      traceSpans.value = await fetchTrace(traceId);
      traceError.value = null;
    } catch (e) {
      traceSpans.value = [];
      traceError.value = errorMessage(e, t("common.requestFailed"));
    }
  }

  function fmtMs(ms: number | null | undefined): string {
    if (ms === null || ms === undefined) return "-";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function fmtUptime(ms: number): string {
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function fmtUsd(v: number): string {
    return formatMoney(v, i18next.language, "USD");
  }

  const qpsSeries = computed(() => (data.value?.requests.perMinute ?? []).map((p) => p.count));
  const qpsLabels = computed(() =>
    (data.value?.requests.perMinute ?? []).map((p) => {
      const d = new Date(p.ts * 60_000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    })
  );
  const lastMinute = computed(() => {
    const series = data.value?.requests.perMinute ?? [];
    return series[series.length - 1];
  });
  const llmTotalCost = computed(() => (data.value?.llm.byModel ?? []).reduce((a, m) => a + m.costUsd, 0));

  const statCards = computed(() => {
    const d = data.value;
    if (!d) return [];
    return [
      { label: t("page.monitoring.qpsLastMinute"), value: String(lastMinute.value?.count ?? 0), sub: t("page.monitoring.min") },
      { label: t("page.monitoring.totalRequests"), value: String(d.requests.total), sub: t("page.monitoring.instrumentedRoutes") },
      { label: t("page.monitoring.errorRate"), value: formatPercent(d.requests.errorRate), sub: `${d.requests.errors} errors` },
      {
        label: t("page.monitoring.latencyP50"),
        value: fmtMs(d.requests.latency.p50),
        sub: `${t("page.monitoring.latencyP95")} ${fmtMs(d.requests.latency.p95)} · ${t("page.monitoring.latencyP99")} ${fmtMs(d.requests.latency.p99)}`,
      },
    ];
  });

  function kindCls(kind: string): string {
    return (
      {
        api: "k-api",
        rag: "k-rag",
        llm: "k-llm",
        doc: "k-doc",
        agent: "k-agent",
      }[kind] ?? "k-other"
    );
  }

  return {
    t,
    data,
    loading,
    expandedTrace,
    traceSpans,
    lastRefreshedAt,
    refreshError,
    traceError,
    refresh,
    openTrace,
    fmtMs,
    fmtUptime,
    fmtUsd,
    qpsSeries,
    qpsLabels,
    lastMinute,
    llmTotalCost,
    statCards,
    kindCls,
  };
}
