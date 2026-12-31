// AppShell 的壳逻辑（从 AppShell.vue 拆出的 composable）：
// 角色导航、路由守卫、在线状态、通知轮询/SSE、语言切换与用户菜单。
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useTranslation } from "i18next-vue";
import {
  BellFilled, TrendCharts, Key, Notebook, Odometer, Collection, ChatDotRound, MagicStick,
  Setting, CircleCheck, User,
} from "@element-plus/icons-vue";
import { getI18nInstance } from "@kai/shared/i18n/translate";
import { fetchCurrentUser } from "@/api/auth";
import { ApiError, api } from "@/api/client";
import {
  currentWorkspaceName as currentName,
  refreshWorkspaces,
  workspaceList as workspaces,
} from "@/lib/domain/workspace-store";
import {
  fetchNotifications, markAllRead, markOneRead,
  type Notification,
} from "@/api/notifications";
import { formatRelative } from "@kai/shared/format";
import { usePresence } from "@/lib/domain/presence";
import { subscribeEvents, type EventStreamHandle } from "@/lib/infra/event-stream";

type AppRole = "owner" | "admin" | "editor" | "viewer";

export interface NavRoleUser {
  role: string;
  platformRole?: string;
}

/** Platform administration pages gate on global User.role (platformRole),
 *  not on the caller's workspace role. */
export function isPlatformAdminPath(path: string): boolean {
  return path === "/admin" || path.startsWith("/admin/");
}

export function canSeeNavItem(item: { href: string; roles?: string[] }, user: NavRoleUser | null): boolean {
  if (!item.roles) return true;
  if (!user) return false;
  const effective = isPlatformAdminPath(item.href) ? (user.platformRole ?? user.role) : user.role;
  return item.roles.includes(effective);
}

/** Route guard: /admin & /admin/* use platformRole (fallback to role for old mocks),
 *  workspace routes use workspace role. */
export function routeGuard(role: string | undefined, path: string, platformRole?: string): boolean {
  const PLATFORM_RESTRICTED: Record<string, AppRole[]> = {
    "/admin": ["owner", "admin"],
  };
  const WORKSPACE_RESTRICTED: Record<string, AppRole[]> = {
    "/agent": ["owner", "admin", "editor", "viewer"],
    "/usage": ["owner", "admin", "editor"],
    "/api-keys": ["owner", "admin", "editor"],
    "/developer": ["owner", "admin", "editor"],
  };
  const effectiveRole = isPlatformAdminPath(path) ? (platformRole ?? role) : role;
  for (const [prefix, roles] of Object.entries({ ...PLATFORM_RESTRICTED, ...WORKSPACE_RESTRICTED })) {
    if (path === prefix || path.startsWith(prefix + "/")) {
      if (!effectiveRole || !roles.includes(effectiveRole as AppRole)) return false;
    }
  }
  return true;
}

export function useAppShell() {
  // AppShell（V2）：
  // 桌面侧栏 + 移动端抽屉 + 顶栏（标题/搜索/通知/语言/主题/用户菜单）。
  // 导航路由区分已接管（router-link）与未迁移（<a> 整页跳转，跨壳纪律）。
  // 401 → /login；网络失败保留壳（离线策略）；Cmd/Ctrl+K 开全局搜索。
  type Role = "owner" | "admin" | "editor" | "viewer";

  interface NavItem {
    labelKey: string;
    href: string;
    icon: object;
    roles?: Role[];
  }

  // 角色导航（与 RBAC 矩阵对齐，路径/角色/文案 key 与 Next 版逐字一致）
  const navGroups: { titleKey: string; items: NavItem[] }[] = [
    {
      titleKey: "page.app-shell.workspaceSection",
      items: [
        { labelKey: "page.app-shell.dashboard", href: "/dashboard", icon: Odometer },
        { labelKey: "page.app-shell.knowledgeBase", href: "/knowledge-base", icon: Collection },
        { labelKey: "page.app-shell.qAndA", href: "/chat", icon: ChatDotRound },
        { labelKey: "page.app-shell.agentResearch", href: "/agent", icon: MagicStick, roles: ["owner", "admin", "editor"] },
      ],
    },
    {
      titleKey: "page.app-shell.teamAndUsage",
      items: [
        { labelKey: "page.app-shell.team", href: "/team", icon: User },
        { labelKey: "page.app-shell.usage", href: "/usage", icon: TrendCharts, roles: ["owner", "admin", "editor"] },
      ],
    },
    {
      titleKey: "page.app-shell.system",
      items: [
        { labelKey: "page.app-shell.apiKeys", href: "/api-keys", icon: Key, roles: ["owner", "admin", "editor"] },
        { labelKey: "page.app-shell.developer", href: "/developer", icon: Notebook, roles: ["owner", "admin", "editor"] },
        { labelKey: "page.app-shell.settings", href: "/settings", icon: Setting },
        { labelKey: "page.app-shell.admin", href: "/admin", icon: CircleCheck, roles: ["owner", "admin"] },
        // 可观测看板（owner/admin）
        { labelKey: "page.app-shell.monitoring", href: "/admin/monitoring", icon: TrendCharts, roles: ["owner", "admin"] },
      ],
    },
  ];

  // 顶栏标题表：按路由映射页面标题（未列出的路径回退通用标题）
  const titleMap: Record<string, string> = {
    "/dashboard": "page.app-shell.dashboard",
    "/knowledge-base": "page.app-shell.knowledgeBase",
    "/chat": "page.app-shell.qAndA",
    "/agent": "page.app-shell.agentResearch",
    "/agent/tasks": "page.agent-tasks.title",
    "/team": "page.app-shell.team",
    "/usage": "page.app-shell.usage",
    "/api-keys": "page.app-shell.apiKeys",
    "/developer": "page.app-shell.developer",
    "/settings": "page.app-shell.settings",
    "/admin": "page.app-shell.admin",
    "/admin/monitoring": "page.app-shell.monitoring",
  };

  const ROLE_BADGE: Record<string, string> = {
    owner: "Owner", admin: "Admin", editor: "Editor", viewer: "Viewer",
  };

  interface CurrentUser {
    id: string;
    name: string;
    email: string;
    role: string;
    platformRole?: string;
  }

  const route = useRoute();
  const router = useRouter();
  const { t } = useTranslation();
  const i18n = getI18nInstance();

  const user = ref<CurrentUser | null>(null);
  const mobileOpen = ref(false);
  const searchOpen = ref(false);
  const notifOpen = ref(false);
  const userMenuOpen = ref(false);
  const langOpen = ref(false);
  const notifs = ref<Notification[]>([]);
  const unread = ref(0);

  // 在线状态：长连接挂在壳上（打开流即在线），事件推全量在线列表
  const { online: onlineUsers, start: presenceStart, stop: presenceStop } = usePresence();
  const onlineCount = computed(() => onlineUsers.value.length);
  const onlineNames = computed(() =>
    onlineUsers.value.map((u) => u.name || u.email || u.userId).join(", ")
  );

  const title = computed(() => {
    const path = String(route.path);
    const key = titleMap[path];
    if (key) return t(key);
    // 动态路由（知识库详情 / 图谱）走前缀匹配，避免一律回退到「工作台」
    if (path.startsWith("/knowledge-base/")) {
      return path.endsWith("/graph") ? t("page.knowledge-graph.knowledgeGraph") : t("page.app-shell.knowledgeBase");
    }
    return t("page.app-shell.defaultTitle");
  });
  const locale = computed(() => i18n.language === "en" ? "en" : "zh-CN");

  let notifTimer: ReturnType<typeof setInterval> | null = null;
  let notifStream: EventStreamHandle | null = null;
  let notifStreamOpen = false;

  function startNotifPolling() {
    if (notifTimer) return;
    notifTimer = setInterval(() => void refreshNotifs(), 30_000);
  }

  function stopNotifPolling() {
    if (!notifTimer) return;
    clearInterval(notifTimer);
    notifTimer = null;
  }

  /** SSE 帧 → 铃铛状态（init 快照 / 新通知 / 未读数变化）。 */
  function applyNotifEvent(event: Record<string, unknown>) {
    if (event.type === "init") {
      notifs.value = Array.isArray(event.notifications)
        ? (event.notifications as Notification[]).slice(0, 10)
        : [];
      unread.value = Number(event.unread ?? 0);
      return;
    }
    if (event.type === "notification") {
      const n = event.notification as Notification | undefined;
      if (n?.id && !notifs.value.some((x) => x.id === n.id)) {
        notifs.value = [n, ...notifs.value].slice(0, 10);
      }
      unread.value = Number(event.unread ?? unread.value + 1);
      return;
    }
    if (event.type === "unread") {
      unread.value = Number(event.unread ?? unread.value);
    }
  }

  function startNotifStream() {
    if (notifStream) return;
    // 长连接优先：连上即停轮询；断线由 subscribeEvents 自动重连，期间恢复
    // 30s 轮询兜底（网关/代理吞流时仍有未读更新）。
    notifStream = subscribeEvents("/api/notifications/events", {
      onOpen: () => {
        notifStreamOpen = true;
        stopNotifPolling();
        void refreshNotifs();
      },
      onError: () => {
        notifStreamOpen = false;
        startNotifPolling();
      },
      onEvent: applyNotifEvent,
    });
  }

  onMounted(async () => {
    // 仅 401 跳登录；网络失败保留壳（离线策略）
    try {
      const u = await fetchCurrentUser().catch((e) => {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      });
      if (u) {
        user.value = {
          id: u.id,
          name: u.name ?? "",
          email: u.email,
          role: u.role ?? "",
          platformRole: u.platformRole as string | undefined,
          // 套餐不挂在用户上（升级改的是 workspace.plan），见 lib/workspace-store.ts
        };
        if (!routeGuard(user.value?.role, route.path, user.value?.platformRole)) await router.replace("/dashboard");
        presenceStart();
        startNotifStream();
      }
    } catch {
      /* offline: keep shell */
    }
    void refreshNotifs();
    if (!notifStreamOpen) startNotifPolling();
    // 工作区列表 + 当前套餐（侧栏徽标 / 升级引导的唯一数据源）
    void refreshWorkspaces();
  });

  onBeforeUnmount(() => {
    stopNotifPolling();
    notifStream?.stop();
    notifStream = null;
    notifStreamOpen = false;
    presenceStop();
  });

  async function refreshNotifs() {
    try {
      const d = await fetchNotifications(10);
      notifs.value = d.notifications ?? [];
      unread.value = d.unread ?? 0;
    } catch {
      /* ignore */
    }
  }

  async function logout() {
    userMenuOpen.value = false;
    try {
      await api.post("/api/auth/logout");
    } catch {
      /* offline: leave anyway */
    }
    window.location.href = "/login";
  }

  async function doMarkAllRead() {
    unread.value = 0;
    notifs.value = notifs.value.map((n) => ({ ...n, read: true }));
    try {
      await markAllRead();
    } catch {
      /* ignore */
    }
  }

  async function doMarkOneRead(id: string) {
    notifs.value = notifs.value.map((n) => (n.id === id ? { ...n, read: true } : n));
    unread.value = Math.max(0, unread.value - 1);
    try {
      await markOneRead(id);
    } catch {
      /* ignore */
    }
  }

  function openNotif(n: Notification) {
    if (!n.read) void doMarkOneRead(n.id);
    if (n.link) {
      notifOpen.value = false;
      window.location.href = n.link; // link 指向的页面可能仍在 Next 侧，整页跳
    }
  }

  function setLocale(l: string) {
    void i18n.changeLanguage(l);
    try {
      localStorage.setItem("kai-locale", l);
    } catch {
      /* ignore */
    }
    document.cookie = `kai-locale=${l}; path=/; max-age=31536000`;
    document.documentElement.lang = l === "en" ? "en" : "zh-CN";
    langOpen.value = false;
  }

  function onHotkey(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      searchOpen.value = true;
    }
  }

  /** 用户菜单命令：settings 已由 Vue 接管（router 跳转），logout 走服务端注销。 */
  function onUserCommand(c: string | number | object) {
    const cmd = String(c);
    if (cmd === "logout") {
      void logout();
      return;
    }
    userMenuOpen.value = false;
    void router.push(cmd);
  }

  onMounted(() => window.addEventListener("keydown", onHotkey));
  onBeforeUnmount(() => window.removeEventListener("keydown", onHotkey));

  const NOTIF_ICON: Record<string, object> = {
    kbReady: Collection,
    agentDone: MagicStick,
    securityAlert: BellFilled,
    emailDigest: BellFilled,
    teamActivity: User,
  };

  function canSee(item: NavItem): boolean {
    return canSeeNavItem(item, user.value);
  }

  const visibleGroups = computed(() =>
    navGroups
      .map((g) => ({ ...g, items: g.items.filter(canSee) }))
      .filter((g) => g.items.length > 0)
  );
  return {
    t, currentName, workspaces, user, mobileOpen, searchOpen, notifOpen, notifs,
    unread, onlineUsers, onlineCount, onlineNames, title, locale, NOTIF_ICON, visibleGroups,
    formatRelative, ROLE_BADGE, doMarkAllRead, openNotif, setLocale, onUserCommand,
  };
}
