// 管理后台的数据加载 + 写操作动作（P1-5：从 AdminView.vue 拆出的 composable）。
// 各接口在 refresh() 里独立容错（Promise.allSettled）：拿得到的先渲染，
// 概览 + 配置齐了才算就绪；写操作失败统一进 actionError 横幅（不静默吞错）。
import { computed, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  User, TrendCharts, Coin, Collection, ChatLineRound, MagicStick, Box, Document,
} from "@element-plus/icons-vue";
import { formatMoney, formatRelative } from "@kai/shared/format";
import { planLabelKey } from "@/lib/domain/plan";
import type { AdminOverview, AdminUser, KbMonitor, SystemConfig } from "@/api/admin";
import {
  fetchOverview, fetchAdminUsers, fetchAdminKbs, fetchAdminConfig, patchAdminConfig,
  setUserStatus, deleteAdminUser, fetchRatelimit, fetchAudit,
  type ProviderStatus, type RateLimitDashboard, type AuditResponse,
} from "@/api/admin";
import { fetchCurrentUser } from "@/api/auth";
import { errorMessage } from "@/api/client";

export function useAdminView() {
  const { t } = useTranslation();

  const overview = ref<AdminOverview | null>(null);
  const users = ref<AdminUser[]>([]);
  const kbs = ref<KbMonitor[]>([]);
  const config = ref<SystemConfig | null>(null);
  const providers = ref<ProviderStatus[]>([]);
  const ratelimit = ref<RateLimitDashboard | null>(null);
  const audit = ref<AuditResponse | null>(null);
  const auditAction = ref("");
  const auditActor = ref("");
  const loading = ref(true);
  const search = ref("");
  const savingCfg = ref(false);
  const loadFailed = ref(false);
  /** 写操作失败横幅（P1-4：不再吞错只刷新，用户能看到失败原因并重试） */
  const actionError = ref<string | null>(null);
  function reportActionError(e: unknown) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
  /** 当前登录者：删号按钮只对 owner 开放，且不显示在自己/其他 Owner 行上 */
  const myId = ref("");
  const myRole = ref("");

  async function loadMe() {
    const me = await fetchCurrentUser().catch(() => null);
    myId.value = me?.id ?? "";
    myRole.value = me?.role ?? "";
  }

  async function refresh() {
    // 各接口独立容错（403/429 等）：拿得到的先渲染，概览+配置齐了才算就绪
    const [o, u, k, c, rl, au] = await Promise.allSettled([
      fetchOverview(),
      fetchAdminUsers(),
      fetchAdminKbs(),
      fetchAdminConfig(),
      fetchRatelimit(),
      fetchAudit(),
    ]);
    if (o.status === "fulfilled") overview.value = o.value;
    if (u.status === "fulfilled") users.value = u.value;
    if (k.status === "fulfilled") kbs.value = k.value;
    if (c.status === "fulfilled") {
      config.value = { ...c.value };
      providers.value = c.value.providers ?? [];
    }
    if (rl.status === "fulfilled") ratelimit.value = rl.value;
    if (au.status === "fulfilled") audit.value = au.value;
    loadFailed.value = !overview.value || !config.value;
    loading.value = false;
  }

  onMounted(() => {
    void refresh();
    void loadMe();
  });

  async function toggleUserStatus(id: string, status: "active" | "banned") {
    actionError.value = null;
    try {
      await setUserStatus(id, status);
    } catch (e) {
      reportActionError(e);
    }
    void refresh();
  }

  async function removeUser(u: AdminUser) {
    if (!window.confirm(t("page.admin.deleteAndAllOfTheirData", { name: u.name }))) return;
    actionError.value = null;
    try {
      await deleteAdminUser(u.id);
    } catch (e) {
      reportActionError(e);
    }
    await refresh();
  }

  async function patchConfig(patch: Partial<SystemConfig>) {
    savingCfg.value = true;
    actionError.value = null;
    try {
      await patchAdminConfig(patch);
    } catch (e) {
      reportActionError(e);
    }
    await refresh();
    savingCfg.value = false;
  }

  const ROLE_OPTIONS = [
    { role: "owner", label: "Owner" },
    { role: "admin", label: "Admin" },
    { role: "editor", label: "Editor" },
    { role: "viewer", label: "Viewer" },
  ];

  function toggle2FARole(role: string, on: boolean) {
    if (!config.value) return;
    const current = new Set(config.value.required2FARoles);
    if (on) current.add(role);
    else current.delete(role);
    const next = ROLE_OPTIONS.map((r) => r.role).filter((r) => current.has(r));
    config.value = { ...config.value, required2FARoles: next };
    void patchConfig({ required2FARoles: next });
  }

  async function searchAudit() {
    actionError.value = null;
    try {
      audit.value = await fetchAudit(auditAction.value || undefined, auditActor.value || undefined);
    } catch (e) {
      reportActionError(e);
    }
  }

  function clearAudit() {
    auditAction.value = "";
    auditActor.value = "";
    void refresh();
  }

  const filteredUsers = computed(() =>
    users.value.filter(
      (u) => u.name.includes(search.value) || u.email.includes(search.value) || u.id.includes(search.value)
    )
  );

  const statusLabel = () => ({ active: t("page.admin.normal"), banned: t("page.admin.banned") } as const);
  const kbStatusLabel = () => ({ ready: t("page.admin.ready"), processing: t("page.admin.processing"), error: t("page.admin.error") } as const);

  function rlKind(kind: string): { label: string; cls: string } {
    const map: Record<string, { label: string; cls: string }> = {
      ip: { label: "IP", cls: "muted" },
      user: { label: t("page.admin.user"), cls: "primary" },
      apikey: { label: "API Key", cls: "outline" },
      kb: { label: t("page.admin.knowledgeBases"), cls: "warn" },
      integration: { label: t("page.admin.integration"), cls: "muted" },
      agent: { label: "Agent", cls: "warn" },
      other: { label: t("page.admin.other"), cls: "outline" },
    };
    return map[kind] ?? map.other;
  }

  function rlResetIn(resetAt: number): string {
    const secs = Math.max(0, Math.ceil((resetAt - Date.now()) / 1000));
    return secs <= 0 ? t("page.admin.resetDone") : `${secs}s`;
  }

  const statCards = computed(() => {
    const s = overview.value?.stats;
    if (!s) return [];
    return [
      { icon: User, label: t("page.admin.totalUsers"), value: s.totalUsers.toLocaleString(), tint: "qa" },
      { icon: TrendCharts, label: t("page.admin.active30d"), value: s.activeUsers30d.toLocaleString(), tint: "api" },
      { icon: Coin, label: t("page.admin.monthlyRevenue"), value: formatMoney(s.monthlyRevenue), tint: "storage" },
      { icon: Collection, label: t("page.admin.totalKbs"), value: s.totalKbs.toLocaleString(), tint: "sky" },
      { icon: ChatLineRound, label: t("page.admin.qAndAThisMonth"), value: s.qaThisMonth.toLocaleString(), tint: "agent" },
      { icon: MagicStick, label: t("page.admin.agentTasksThisMonth"), value: s.agentTasksThisMonth.toLocaleString(), tint: "pink" },
      { icon: Box, label: t("page.admin.storageUsed"), value: `${s.storageUsedGb} GB`, tint: "orange" },
      { icon: Document, label: t("page.admin.totalDocuments"), value: s.totalDocs.toLocaleString(), tint: "teal" },
    ];
  });

  function planLabel(plan: string): string {
    const key = planLabelKey(plan);
    return key ? t(key) : plan;
  }

  const maxRev = computed(() => Math.max(...(overview.value?.revenueTrend ?? []).map((r) => r.revenue), 1));
  const noRevenue = computed(() => (overview.value?.revenueTrend ?? []).every((r) => !r.revenue));

  return {
    t,
    formatMoney,
    formatRelative,
    overview,
    users,
    kbs,
    config,
    providers,
    ratelimit,
    audit,
    auditAction,
    auditActor,
    loading,
    search,
    savingCfg,
    loadFailed,
    actionError,
    myId,
    myRole,
    ROLE_OPTIONS,
    refresh,
    toggleUserStatus,
    removeUser,
    patchConfig,
    toggle2FARole,
    searchAudit,
    clearAudit,
    filteredUsers,
    statusLabel,
    kbStatusLabel,
    rlKind,
    rlResetIn,
    statCards,
    planLabel,
    maxRev,
    noRevenue,
  };
}
