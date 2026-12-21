// 工作台的数据加载 + 派生（P1-5：从 DashboardView.vue 拆出的 composable）。
// 5 个 API 并发拉取（契约冻结）：/api/auth/me、/api/knowledge-base、/api/usage、
// /api/chat/conversations?limit=5、/api/agent/tasks；任一项失败按空值兜底。
import { computed, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import { ChatDotRound, Collection, Document, Odometer } from "@element-plus/icons-vue";
import { api } from "@/api/client";
import { formatRelative } from "@kai/shared/format";
import { currentPlan } from "@/lib/domain/workspace-store";
import { planLabelKey } from "@/lib/domain/plan";

interface CurrentUser { name: string; role: string }
interface KbItem { id: string; name: string; stats?: { total: number; ready: number; processing: number; chunks: number } }
interface Conversation { id: string; kbId: string; title: string; messages: { role: string; content: string; createdAt: number }[]; updatedAt: number }
interface AgentTask { id: string; topic: string; status: "queued" | "running" | "done" | "failed"; steps: { role: string; status: string; progress: number }[]; updatedAt: number }

const AGENT_ROLES = ["owner", "admin", "editor"];

export function useDashboardView() {
  const { t } = useTranslation();

  const user = ref<CurrentUser | null>(null);
  const kbs = ref<KbItem[]>([]);
  const convs = ref<Conversation[]>([]);
  const tasks = ref<AgentTask[]>([]);
  const qaUsed = ref(0);
  const qaLimit = ref<number | null>(null);
  const trend = ref<{ date: string; qa: number }[]>([]);
  const loading = ref(true);

  onMounted(async () => {
    try {
      const [meRes, kbRes, usageRes, convRes, taskRes] = await Promise.all([
        api.get<{ user?: CurrentUser }>("/api/auth/me").catch(() => null),
        api.get<{ kbs?: KbItem[] }>("/api/knowledge-base").catch(() => null),
        api.get<{ usage?: { qaUsed?: number; qaLimit?: number | null; trend?: { date: string; qa: number }[] } }>("/api/usage").catch(() => null),
        api.get<{ conversations?: Conversation[] }>("/api/chat/conversations?limit=5").catch(() => null),
        api.get<{ tasks?: AgentTask[] }>("/api/agent/tasks").catch(() => null),
      ]);
      if (meRes?.user) user.value = meRes.user;
      kbs.value = kbRes?.kbs ?? [];
      const u = usageRes?.usage;
      if (u) {
        qaUsed.value = u.qaUsed ?? 0;
        qaLimit.value = u.qaLimit ?? null;
        trend.value = (u.trend ?? []).map((x) => ({ date: x.date, qa: x.qa }));
      }
      convs.value = convRes?.conversations ?? [];
      tasks.value = taskRes?.tasks ?? [];
    } finally {
      loading.value = false;
    }
  });

  const totalDocs = computed(() => kbs.value.reduce((sum, kb) => sum + (kb.stats?.total ?? 0), 0));
  const kbMap = computed(() => new Map(kbs.value.map((kb) => [kb.id, kb.name])));

  // 套餐读后端当前工作区套餐（升级写 workspace.plan，user.plan 不随升级变化）
  const planLabel = computed(() => {
    const key = planLabelKey(currentPlan.value);
    return key ? t(key) : currentPlan.value || t("page.dashboard.free");
  });

  const stats = computed(() => [
    {
      label: t("page.dashboard.qAndAThisMonth"), value: qaUsed.value.toLocaleString(), sub: t("page.dashboard.times"),
      trend: qaLimit.value ? t("page.dashboard.usageNormal") : t("page.dashboard.unlimited"),
      icon: ChatDotRound,
    },
    {
      label: t("page.dashboard.remainingQuota"),
      value: qaLimit.value === null ? "∞" : (qaLimit.value - qaUsed.value).toLocaleString(),
      sub: qaLimit.value === null ? "" : t("page.dashboard.times"),
      // 套餐名已在欢迎语上方 chip 展示（planLabel），此处不再重复
      trend: "",
      icon: Odometer,
    },
    {
      label: t("page.dashboard.knowledgeBase"), value: String(kbs.value.length), sub: t("page.dashboard.countUnit"),
      trend: kbs.value.length > 0 ? t("page.dashboard.created") : t("page.dashboard.none"),
      icon: Collection,
    },
    {
      label: t("page.dashboard.totalDocuments"), value: totalDocs.value.toLocaleString(), sub: t("page.dashboard.docs"),
      trend: totalDocs.value > 0 ? t("page.dashboard.indexed") : t("page.dashboard.none"),
      icon: Document,
    },
  ]);

  const recentQA = computed(() =>
    convs.value.slice(0, 5).map((c) => {
      const lastUser = [...c.messages].reverse().find((m) => m.role === "user");
      return {
        id: c.id, kbId: c.kbId,
        q: lastUser?.content ?? c.title,
        kb: kbMap.value.get(c.kbId) ?? t("page.dashboard.unknownKb"),
        time: formatRelative(c.updatedAt),
      };
    })
  );

  function taskProgress(task: AgentTask): number {
    if (task.status === "done") return 100;
    if (task.status === "queued") return 0;
    const done = task.steps.filter((s) => s.status === "done").length;
    return task.steps.length > 0 ? Math.round((done / task.steps.length) * 100) : 0;
  }

  function taskStepLabel(task: AgentTask): string {
    if (task.status === "done") return t("page.dashboard.done");
    if (task.status === "failed") return t("page.dashboard.failed");
    if (task.status === "queued") return t("page.dashboard.queued");
    const running = task.steps.find((s) => s.status === "running");
    const labels: Record<string, string> = {
      planner: t("common.agentStages.plan"), searcher: t("common.agentStages.search"),
      analyzer: t("common.agentStages.analyze"), writer: t("common.agentStages.write"),
    };
    return running ? labels[running.role] ?? running.role : t("page.dashboard.running");
  }

  const canSeeAgent = computed(() => !!user.value && AGENT_ROLES.includes(user.value.role));
  const chartData = computed(() => (trend.value.length > 0 ? trend.value.map((x) => x.qa) : undefined));
  const chartLabels = computed(() => (trend.value.length > 0 ? trend.value.map((x) => x.date) : undefined));

  return {
    t,
    loading,
    user,
    tasks,
    stats,
    planLabel,
    canSeeAgent,
    trend,
    chartData,
    chartLabels,
    taskProgress,
    taskStepLabel,
    recentQA,
  };
}
