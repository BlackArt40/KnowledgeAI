// 开发者门户的数据加载 + Webhook CRUD + 用量分桶（P1-5：从 DeveloperView.vue
// 拆出的 composable）。四个 tab 共用：快速开始（静态）/ Webhook / 用量 / 集成。
import { computed, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  fetchWebhooks, fetchCallLogs, createWebhook, patchWebhook, deleteWebhook, testWebhook,
  type WebhookSub, type Delivery, type CallLog,
} from "@/api/developer";
import { errorMessage } from "@/api/client";
import type { CreateWebhookInput } from "@kai/shared/contracts/webhooks";

export const EVENTS = ["kb.ready", "agent.completed", "usage.alert"] as const;

export function useDeveloperView() {
  const { t } = useTranslation();

  const tab = ref("quickstart");
  const loading = ref(true);
  const webhooks = ref<WebhookSub[]>([]);
  const deliveries = ref<Delivery[]>([]);
  const logs = ref<CallLog[]>([]);

  const createOpen = ref(false);
  const whName = ref("");
  const whUrl = ref("");
  const whSecret = ref("");
  const whEvents = ref<CreateWebhookInput["events"]>(["kb.ready"]);
  const creating = ref(false);
  const error = ref("");
  /** 页面级写操作失败提示（P1-4：启停/删除/测试/加载失败不再静默） */
  const actionError = ref("");

  async function load() {
    loading.value = true;
    try {
      const [wh, lg] = await Promise.all([fetchWebhooks(), fetchCallLogs()]);
      webhooks.value = wh.webhooks;
      deliveries.value = wh.deliveries;
      logs.value = lg;
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
    loading.value = false;
  }

  onMounted(() => void load());

  async function submitCreate() {
    error.value = "";
    if (!whUrl.value.trim()) {
      error.value = t("page.developer.endpointUrlIsRequired");
      return;
    }
    if (whEvents.value.length === 0) {
      error.value = t("page.developer.pickAtLeastOneEvent");
      return;
    }
    creating.value = true;
    try {
      await createWebhook({ name: whName.value, url: whUrl.value, secret: whSecret.value, events: whEvents.value });
      createOpen.value = false;
      whName.value = "";
      whUrl.value = "";
      whSecret.value = "";
      whEvents.value = ["kb.ready"];
      void load();
    } catch (e) {
      error.value = e instanceof Error && e.message && !e.message.startsWith("API ") ? e.message : t("page.developer.requestFailedPleaseRetry");
    } finally {
      creating.value = false;
    }
  }

  async function toggleWebhook(sub: WebhookSub) {
    actionError.value = "";
    try {
      await patchWebhook(sub.id, { active: !sub.active });
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
    void load();
  }

  async function removeWebhook(id: string) {
    actionError.value = "";
    try {
      await deleteWebhook(id);
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
    void load();
  }

  async function runTest(id: string) {
    actionError.value = "";
    try {
      await testWebhook(id);
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
    void load();
  }

  function fmtTime(ts: number): string {
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  /** 调用日志按小时分桶（近 24h）供用量图使用 */
  const hourBuckets = computed(() => {
    const now = Date.now();
    const labels: string[] = [];
    const data: number[] = [];
    for (let i = 23; i >= 0; i--) {
      const start = now - i * 3600_000;
      const end = start + 3600_000;
      labels.push(i % 3 === 0 ? `${new Date(start).getHours()}h` : "");
      data.push(logs.value.filter((l) => l.ts >= start && l.ts < end).length);
    }
    return { labels, data };
  });

  const totalCalls = computed(() => logs.value.length);
  const avgLatency = computed(() =>
    logs.value.length ? Math.round(logs.value.reduce((s, l) => s + l.latencyMs, 0) / logs.value.length) : 0
  );
  const byEndpoint = computed(() => {
    const m = new Map<string, number>();
    for (const l of logs.value) m.set(l.endpoint, (m.get(l.endpoint) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  });

  return {
    t,
    tab,
    loading,
    webhooks,
    deliveries,
    logs,
    createOpen,
    whName,
    whUrl,
    whSecret,
    whEvents,
    creating,
    error,
    actionError,
    load,
    submitCreate,
    toggleWebhook,
    removeWebhook,
    runTest,
    fmtTime,
    hourBuckets,
    totalCalls,
    avgLatency,
    byEndpoint,
  };
}
