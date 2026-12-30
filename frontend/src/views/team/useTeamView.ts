// 团队页的数据加载 + 写操作 + 活动流（从 TeamView.vue 拆出的 composable）。
// 角色能力来自后端 /api/team（permissions / matrix），前端不再硬编码角色；
// 只能管理严格低于自己等级的角色（同后端 outranks 口径）。
import { computed, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  downloadTeamActivityCsv,
  fetchTeam,
  fetchTeamActivity,
  inviteMember,
  patchKbAccess,
  setKbMemberRole,
  type ActivityCategory,
  type SharedKbRow,
  type TeamActivityItem,
  type TeamData,
  type TeamMember,
} from "@/api/team";
import { fetchCurrentUser } from "@/api/auth";
import { removeWorkspaceMember, updateWorkspaceMemberRole } from "@/api/workspaces";
import { errorMessage } from "@/api/client";

export function useTeamView() {
  const { t } = useTranslation();

  const data = ref<TeamData | null>(null);
  const loading = ref(true);
  const me = ref<{ id: string; role: string; email: string } | null>(null);
  const inviteOpen = ref(false);
  const inviteEmail = ref("");
  const inviteRole = ref("editor");
  const inviteBusy = ref(false);
  const inviteError = ref<string | null>(null);
  const inviteLink = ref("");
  const actionError = ref<string | null>(null);
  const roleDialogRow = ref<SharedKbRow | null>(null);
  const roleError = ref<string | null>(null);
  const ROLE_BADGE: Record<string, string> = {
    owner: "Owner", admin: "Admin", editor: "Editor", viewer: "Viewer",
  };
  const ROLES = ["owner", "admin", "editor", "viewer"];
  const ROLE_RANK: Record<string, number> = { owner: 0, admin: 1, editor: 2, viewer: 3 };
  const ACCESS_LEVELS = ["view", "edit", "private"];
  /** 能力矩阵的行顺序；能力名与后端 Permission 字面量一一对应。 */
  const CAPS: { key: string; label: string }[] = [
    { key: "kb.read", label: "page.team.capKbRead" },
    { key: "kb.create", label: "page.team.capKbCreate" },
    { key: "kb.edit", label: "page.team.capKbEdit" },
    { key: "kb.delete", label: "page.team.capKbDelete" },
    { key: "chat.use", label: "page.team.capChatUse" },
    { key: "agent.run", label: "page.team.capAgentRun" },
    { key: "member.invite", label: "page.team.capMemberInvite" },
    { key: "member.manage", label: "page.team.capMemberManage" },
    { key: "team.settings", label: "page.team.capTeamSettings" },
  ];

  /** 共享访问级别 → 可读文案（后端存的是 view/edit/private） */
  function accessLabel(access: string): string {
    const map: Record<string, string> = {
      view: "page.team.everyoneRead",
      edit: "page.team.memberEditable",
      private: "page.team.onlyOwnerAdmin",
    };
    return map[access] ? t(map[access]) : access;
  }

  const permissions = computed(() => data.value?.permissions ?? []);
  const canManage = computed(() => permissions.value.includes("member.manage"));
  const canInvite = computed(() => permissions.value.includes("member.invite"));
  const myRank = computed(() => ROLE_RANK[me.value?.role ?? ""] ?? 99);
  /** 只能管理严格低于自己的角色：同级/上级（含 Owner）不可动。 */
  function canManageTarget(m: TeamMember): boolean {
    if (!canManage.value || m.email.toLowerCase() === me.value?.email.toLowerCase() || (m.userId != null && m.userId === me.value?.id)) return false;
    return myRank.value < (ROLE_RANK[m.role] ?? 99);
  }
  /** 只能授予严格低于自己的角色（Owner 不在可授予范围内）。 */
  const assignableRoles = computed(() =>
    ROLES.filter((r) => r !== "owner" && (ROLE_RANK[r] ?? 99) > myRank.value)
  );
  const roleDialogMembers = computed(() =>
    (data.value?.members ?? []).filter((m) => m.role !== "owner")
  );
  const roleDialogOpen = computed({
    get: () => roleDialogRow.value !== null,
    set: (open: boolean) => {
      if (!open) {
        roleDialogRow.value = null;
        roleError.value = null;
      }
    },
  });

  /** 管理者可改任意共享库；KB 所有者可改自己的库（后端同口径）。 */
  function canEditKbAccess(row: SharedKbRow): boolean {
    return canManage.value || row.isOwner;
  }

  async function refresh() {
    try {
      data.value = await fetchTeam();
      if (roleDialogRow.value) {
        const kbId = roleDialogRow.value.kbId;
        roleDialogRow.value = data.value.sharedKbs.find((r) => r.kbId === kbId) ?? null;
      }
    } catch {
      /* ignore */
    }
    loading.value = false;
    if (canManage.value) void loadActivity();
  }

  // ── 团队活动流（可观测与通知） ────────────────────────────────────────────
  const ACTIVITY_FILTERS: { key: "all" | ActivityCategory; label: string }[] = [
    { key: "all", label: "page.team.catAll" },
    { key: "member", label: "page.team.catMember" },
    { key: "permission", label: "page.team.catPermission" },
    { key: "share", label: "page.team.catShare" },
    { key: "content", label: "page.team.catContent" },
    { key: "team", label: "page.team.catTeam" },
    { key: "security", label: "page.team.catSecurity" },
  ];

  const ACTIVITY_ACTION_KEYS: Record<string, string> = {
    "kb.access_change": "page.team.actKbAccess",
    "doc.access_change": "page.team.actDocAccess",
    "sharelink.create": "page.team.actShareCreate",
    "sharelink.revoke": "page.team.actShareRevoke",
    "doc.delete": "page.team.actDocDelete",
  };

  const activity = ref<TeamActivityItem[]>([]);
  const activityCategory = ref<"all" | ActivityCategory>("all");
  const activityQuery = ref("");
  const activityCounts = ref<Record<ActivityCategory, number>>({
    member: 0, permission: 0, share: 0, content: 0, team: 0, security: 0,
  });
  const activityTotal = ref(0);
  const activityCursor = ref<number | undefined>();
  const activityLoading = ref(false);
  const activityError = ref<string | null>(null);
  const exportingActivity = ref(false);
  let activitySeq = 0;

  const activityAllCount = computed(() =>
    Object.values(activityCounts.value).reduce((sum, n) => sum + n, 0)
  );

  function activityAction(item: TeamActivityItem): string {
    const key = ACTIVITY_ACTION_KEYS[item.action];
    return key ? t(key) : item.action;
  }

  async function loadActivity(reset = true) {
    const seq = ++activitySeq;
    if (reset) activityLoading.value = true;
    activityError.value = null;
    try {
      const page = await fetchTeamActivity({
        category: activityCategory.value,
        q: activityQuery.value,
        limit: 20,
        before: reset ? undefined : activityCursor.value,
      });
      if (seq !== activitySeq) return;
      activity.value = reset ? page.items : [...activity.value, ...page.items];
      activityCounts.value = page.counts;
      activityTotal.value = page.total;
      activityCursor.value = page.nextCursor;
    } catch {
      if (seq === activitySeq) activityError.value = t("page.team.activityLoadFailed");
    } finally {
      if (seq === activitySeq) activityLoading.value = false;
    }
  }

  function selectActivityCategory(key: "all" | ActivityCategory) {
    if (activityCategory.value === key) return;
    activityCategory.value = key;
    void loadActivity();
  }

  async function exportActivity() {
    exportingActivity.value = true;
    activityError.value = null;
    try {
      await downloadTeamActivityCsv({
        category: activityCategory.value,
        q: activityQuery.value,
      });
    } catch {
      activityError.value = t("page.team.activityLoadFailed");
    } finally {
      exportingActivity.value = false;
    }
  }

  onMounted(async () => {
    const u = await fetchCurrentUser().catch(() => null);
    if (u) me.value = { id: u.id, role: u.role ?? "", email: u.email };
    await refresh();
  });

  function openInvite() {
    inviteError.value = null;
    inviteLink.value = "";
    inviteRole.value = assignableRoles.value.includes("editor")
      ? "editor"
      : assignableRoles.value[0] ?? "viewer";
    inviteOpen.value = true;
  }

  async function submitInvite() {
    if (!inviteEmail.value.trim()) return;
    inviteBusy.value = true;
    inviteError.value = null;
    try {
      const res = await inviteMember(inviteEmail.value.trim(), inviteRole.value);
      await refresh();
      if (res?.inviteUrl) {
        // 演示模式未配置邮件发送：把邀请链接直接给邀请人。
        inviteLink.value = res.inviteUrl;
        inviteEmail.value = "";
      } else {
        inviteOpen.value = false;
        inviteEmail.value = "";
      }
    } catch (e) {
      inviteError.value = errorMessage(e, t("page.settings.networkErrorPleaseRetry"));
    } finally {
      inviteBusy.value = false;
    }
  }

  async function changeRole(email: string, role: string) {
    actionError.value = null;
    try {
      await updateWorkspaceMemberRole(email, role);
      await refresh();
    } catch (e) {
      actionError.value = errorMessage(e, t("page.settings.saveFailed"));
      await refresh();
    }
  }

  async function remove(email: string) {
    if (!window.confirm(t("page.team.removeMember"))) return;
    actionError.value = null;
    try {
      await removeWorkspaceMember(email);
      await refresh();
    } catch (e) {
      actionError.value = errorMessage(e, t("page.settings.saveFailed"));
    }
  }

  async function changeKbAccess(row: SharedKbRow, access: string) {
    if (access === row.access) return;
    actionError.value = null;
    try {
      await patchKbAccess(row.kbId, access);
      await refresh();
    } catch (e) {
      actionError.value = errorMessage(e, t("page.settings.saveFailed"));
      await refresh();
    }
  }

  function openRoleDialog(row: SharedKbRow) {
    roleError.value = null;
    roleDialogRow.value = row;
  }

  async function changeMemberRole(email: string, value: string) {
    const row = roleDialogRow.value;
    if (!row || (row.memberRoles?.[email] ?? "") === value) return;
    roleError.value = null;
    try {
      await setKbMemberRole(row.kbId, email, value === "" ? null : value);
      await refresh();
    } catch (e) {
      roleError.value = errorMessage(e, t("page.settings.saveFailed"));
      await refresh();
    }
  }

  return {
    t,
    data,
    loading,
    me,
    inviteOpen,
    inviteEmail,
    inviteRole,
    inviteBusy,
    inviteError,
    inviteLink,
    actionError,
    roleDialogRow,
    roleError,
    ROLE_BADGE,
    ROLES,
    ROLE_RANK,
    ACCESS_LEVELS,
    CAPS,
    permissions,
    canManage,
    canInvite,
    myRank,
    canManageTarget,
    assignableRoles,
    roleDialogMembers,
    roleDialogOpen,
    canEditKbAccess,
    accessLabel,
    refresh,
    ACTIVITY_FILTERS,
    activity,
    activityCategory,
    activityQuery,
    activityCounts,
    activityTotal,
    activityCursor,
    activityLoading,
    activityError,
    exportingActivity,
    activityAllCount,
    activityAction,
    loadActivity,
    selectActivityCategory,
    exportActivity,
    openInvite,
    submitInvite,
    changeRole,
    remove,
    changeKbAccess,
    openRoleDialog,
    changeMemberRole,
  };
}
