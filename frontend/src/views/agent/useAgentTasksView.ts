// 全部历史任务页数据层：复用现有 /api/agent/tasks 与 /api/agent/tasks/[id]。
// 列表接口只返回本人任务；深链 ?task= 或同工作区共享任务凭 id 走详情接口读取（服务端鉴权）。
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useTranslation } from "i18next-vue";
import { getI18nInstance } from "@kai/shared/i18n/translate";
import { formatRelative } from "@kai/shared/format";
import { fetchCurrentUser } from "@/api/auth";
import { ApiError, errorMessage } from "@/api/client";
import {
  deleteAgentTask,
  fetchAgentTask,
  fetchAgentTasks,
  type AgentTask,
} from "@/api/agent";
import {
  filterAgentTasks,
  type FormatFilter,
  type StatusFilter,
} from "@/lib/domain/agent-tasks";

export const PAGE_SIZE = 10;

export function useAgentTasksView() {
  const { t } = useTranslation();
  const route = useRoute();
  const router = useRouter();
  const i18n = getI18nInstance();
  const locale = computed(() => (i18n.language === "en" ? "en" : "zh-CN"));

  const tasks = ref<AgentTask[]>([]);
  const selectedId = ref<string | null>(null);
  const selectedTask = ref<AgentTask | null>(null);
  const loading = ref(true);
  const detailLoading = ref(false);
  const error = ref<string | null>(null);
  const actionError = ref<string | null>(null);
  const deleting = ref(false);

  const scope = ref<"mine" | "workspace">(route.query.scope === "workspace" ? "workspace" : "mine");
  const search = ref("");
  const statusFilter = ref<StatusFilter>("all");
  const formatFilter = ref<FormatFilter>("all");
  const page = ref(1);

  const myUserId = ref("");
  const canManageTeam = ref(false);
  const canRunAgent = ref(true);

  const detailCache = new Map<string, AgentTask>();
  let loadSeq = 0;

  const filteredTasks = computed(() =>
    filterAgentTasks(tasks.value, {
      query: search.value,
      status: statusFilter.value,
      format: formatFilter.value,
    })
  );

  const paginatedTasks = computed(() => {
    const start = (page.value - 1) * PAGE_SIZE;
    return filteredTasks.value.slice(start, start + PAGE_SIZE);
  });

  const counts = computed(() => ({
    total: tasks.value.length,
    done: tasks.value.filter((x) => x.status === "done").length,
    active: tasks.value.filter((x) => x.status === "running" || x.status === "queued").length,
    failed: tasks.value.filter((x) => x.status === "failed").length,
  }));

  function canDelete(task: AgentTask | null): boolean {
    if (!task) return false;
    return (!!task.userId && task.userId === myUserId.value) || canManageTeam.value;
  }

  function syncRouteTask(id: string | null) {
    const current = typeof route.query.task === "string" ? route.query.task : null;
    if (current === id) return;
    const query = { ...route.query } as Record<string, string | string[]>;
    if (id) query.task = id;
    else delete query.task;
    void router.replace({ query });
  }

  function upsertListItem(task: AgentTask) {
    const idx = tasks.value.findIndex((x) => x.id === task.id);
    if (idx >= 0) {
      const next = [...tasks.value];
      next[idx] = { ...next[idx], ...task };
      tasks.value = next;
    } else {
      tasks.value = [task, ...tasks.value];
    }
  }

  async function selectTask(id: string, updateRoute = true) {
    selectedId.value = id;
    actionError.value = null;
    if (updateRoute) syncRouteTask(id);

    const fallback = detailCache.get(id) ?? tasks.value.find((x) => x.id === id) ?? null;
    if (fallback) selectedTask.value = fallback;
    detailLoading.value = true;
    try {
      const fresh = await fetchAgentTask(id);
      if (fresh) {
        detailCache.set(id, fresh);
        if (selectedId.value === id) selectedTask.value = fresh;
        upsertListItem(fresh);
      }
    } catch (e) {
      if (!fallback) {
        selectedTask.value = null;
        actionError.value = e instanceof ApiError && e.message ? e.message : t("common.requestFailed");
      }
    } finally {
      if (selectedId.value === id) detailLoading.value = false;
    }
  }

  function syncScopeRoute() {
    const current = route.query.scope === "workspace" ? "workspace" : "mine";
    if (current === scope.value) return;
    const query = { ...route.query } as Record<string, string | string[]>;
    if (scope.value === "workspace") query.scope = "workspace";
    else delete query.scope;
    void router.replace({ query });
  }

  async function refresh(useQueryTask = true) {
    const requestedScope = scope.value;
    const seq = ++loadSeq;
    loading.value = true;
    error.value = null;
    try {
      const list = await fetchAgentTasks(requestedScope === "workspace" ? "workspace" : undefined);
      if (seq !== loadSeq) return;
      tasks.value = list;
      detailCache.clear();
      const queryTask = useQueryTask && typeof route.query.task === "string" ? route.query.task : "";
      const keepSelected =
        selectedId.value && list.some((x) => x.id === selectedId.value) ? selectedId.value : null;
      const targetId = queryTask || keepSelected || filteredTasks.value[0]?.id || null;
      if (targetId) await selectTask(targetId, false);
      else selectedTask.value = null;
    } catch (e) {
      if (seq === loadSeq) error.value = errorMessage(e, t("common.requestFailed"));
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  watch(scope, () => {
    page.value = 1;
    syncRouteTask(null);
    syncScopeRoute();
    void refresh(false);
  });

  watch(
    () => route.query.scope,
    (s) => {
      const next = s === "workspace" ? "workspace" : "mine";
      if (next !== scope.value) scope.value = next;
    }
  );

  function resetFilters() {
    search.value = "";
    statusFilter.value = "all";
    formatFilter.value = "all";
  }

  watch([search, statusFilter, formatFilter], () => {
    page.value = 1;
    if (selectedId.value && filteredTasks.value.some((x) => x.id === selectedId.value)) return;
    const first = filteredTasks.value[0];
    if (first) void selectTask(first.id, false);
    else {
      selectedId.value = null;
      selectedTask.value = null;
      syncRouteTask(null);
    }
  });

  watch(
    () => route.query.task,
    (q) => {
      const id = typeof q === "string" ? q : "";
      if (id && id !== selectedId.value) void selectTask(id, false);
    }
  );

  watch(filteredTasks, (list) => {
    const maxPage = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (page.value > maxPage) page.value = maxPage;
  });

  async function removeSelected() {
    const target = selectedTask.value;
    if (!target || deleting.value) return;
    if (!window.confirm(t("page.agent-tasks.deleteConfirm", { name: target.topic }))) return;
    deleting.value = true;
    actionError.value = null;
    try {
      await deleteAgentTask(target.id);
      detailCache.delete(target.id);
      const rest = tasks.value.filter((x) => x.id !== target.id);
      tasks.value = rest;
      selectedId.value = null;
      const next = filterAgentTasks(rest, {
        query: search.value,
        status: statusFilter.value,
        format: formatFilter.value,
      })[0];
      if (next) await selectTask(next.id);
      else {
        selectedTask.value = null;
        syncRouteTask(null);
      }
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    } finally {
      deleting.value = false;
    }
  }

  onMounted(() => {
    void fetchCurrentUser().then((u) => {
      myUserId.value = u?.id ?? "";
      canManageTeam.value = u?.role === "owner" || u?.role === "admin";
      canRunAgent.value = u?.role !== "viewer";
    });
    void refresh();
  });

  function relTime(ts: number) {
    return formatRelative(ts, locale.value);
  }

  return {
    t, tasks, filteredTasks, paginatedTasks, counts,
    selectedId, selectedTask, loading, detailLoading, error, actionError, deleting,
    scope, search, statusFilter, formatFilter, page, pageSize: PAGE_SIZE,
    canRunAgent, canDelete, selectTask, refresh, resetFilters, removeSelected, relTime,
  };
}
