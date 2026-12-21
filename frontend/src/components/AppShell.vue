<script setup lang="ts">
// 应用外壳：桌面侧栏 + 移动抽屉 + 顶栏；逻辑在 ./useAppShell。
import { Menu, Search, BellFilled, Finished, Compass, CircleCheck, SwitchButton } from "@element-plus/icons-vue";
import AppSidebar from "@/components/app-shell/AppSidebar.vue";
import ThemeToggle from "@/components/ThemeToggle.vue";
import GlobalSearch from "@/components/GlobalSearch.vue";
import { useAppShell } from "./app-shell/useAppShell";

const {
  t, currentName, onFreePlan, workspaces, user, mobileOpen, searchOpen, notifOpen, notifs,
  unread, onlineUsers, onlineCount, onlineNames, title, locale, NOTIF_ICON, visibleGroups,
  formatRelative, ROLE_BADGE, doMarkAllRead, openNotif, setLocale, onUserCommand,
} = useAppShell();
</script>

<template>
  <div class="shell">
    <GlobalSearch v-model:open="searchOpen" />

    <!-- 桌面侧栏 -->
    <AppSidebar
      v-model:mobile-open="mobileOpen"
      :groups="visibleGroups"
      :current-name="currentName"
      :workspaces="workspaces"
      :on-free-plan="onFreePlan"
    />

    <!-- 主区 -->
    <div class="main">
      <header class="topbar">
        <button
          class="menu-btn lg:hidden"
          :aria-label="t('page.app-shell.openMenu')"
          @click="mobileOpen = true"
        >
          <el-icon :size="16">
            <Menu />
          </el-icon>
        </button>
        <h1 class="page-title">
          {{ title }}
        </h1>

        <div class="topbar-right">
          <button
            class="search-btn hidden sm:inline-flex"
            data-testid="search-entry"
            @click="searchOpen = true"
          >
            <el-icon :size="14">
              <Search />
            </el-icon>
            <span class="search-label">{{ t("page.app-shell.search") }}</span>
            <!-- 可见文本必须包含在可访问名里；快捷键对名字没有信息量，排除掉。 -->
            <kbd
              class="kbd"
              aria-hidden="true"
            >⌘K</kbd>
          </button>
          <button
            class="icon-btn sm:hidden"
            data-testid="search-entry"
            :aria-label="t('page.app-shell.globalSearch')"
            @click="searchOpen = true"
          >
            <el-icon :size="14">
              <Search />
            </el-icon>
          </button>

          <el-popover
            v-if="onlineCount > 0"
            placement="bottom-end"
            :width="248"
            trigger="click"
          >
            <template #reference>
              <button
                type="button"
                class="presence-chip"
                :aria-label="t('page.app-shell.online', { count: onlineCount })"
                :title="onlineNames"
              >
                <span class="presence-dot" />
                {{ onlineCount }}
              </button>
            </template>
            <p class="presence-title">
              {{ t("page.app-shell.onlineMembers") }}
            </p>
            <ul class="presence-list">
              <li
                v-for="u in onlineUsers"
                :key="u.userId"
                class="presence-row"
              >
                <span class="presence-avatar">{{ (u.name || u.email || "?").charAt(0) }}</span>
                <span class="presence-name">
                  {{ u.name || u.email }}
                  <span
                    v-if="u.name && u.email"
                    class="presence-mail"
                  >{{ u.email }}</span>
                </span>
              </li>
            </ul>
          </el-popover>

          <el-popover
            v-model:visible="notifOpen"
            placement="bottom-end"
            :width="360"
            trigger="click"
          >
            <template #reference>
              <!-- 不要在这里再写 @click 手动 toggle：el-popover 的 trigger="click"
                   已经会翻 v-model:visible，两边同时翻转 = 点开即关（2026-10-24 修） -->
              <button
                class="icon-btn"
                data-testid="notif-bell"
              >
                <el-icon
                  :size="14"
                  aria-hidden="true"
                >
                  <BellFilled />
                </el-icon>
                <span class="sr-only">{{ t("page.app-shell.notifications") }}</span>
                <span
                  v-if="unread > 0"
                  class="unread-badge"
                  aria-hidden="true"
                >{{ unread > 9 ? "9+" : unread }}</span>
              </button>
            </template>
            <div class="notif-panel">
              <div class="notif-head">
                <span>{{ t("page.app-shell.notifications") }}</span>
                <button
                  v-if="unread > 0"
                  class="notif-markall"
                  @click="doMarkAllRead"
                >
                  <el-icon :size="12">
                    <Finished />
                  </el-icon> {{ t("page.app-shell.markAllAsRead") }}
                </button>
              </div>
              <div class="notif-list kai-scroll">
                <div
                  v-if="notifs.length === 0"
                  class="notif-empty"
                >
                  {{ t("page.app-shell.noNotifications") }}
                </div>
                <button
                  v-for="n in notifs"
                  :key="n.id"
                  type="button"
                  class="notif-item"
                  :class="{ unread: !n.read }"
                  @click="openNotif(n)"
                >
                  <span
                    class="notif-icon"
                    :class="{ alert: n.type === 'securityAlert', team: n.type === 'teamActivity' }"
                  >
                    <el-icon :size="13"><component :is="NOTIF_ICON[n.type] ?? BellFilled" /></el-icon>
                  </span>
                  <span class="notif-body">
                    <span class="notif-title">
                      <span
                        v-if="!n.read"
                        class="dot"
                      />{{ n.title }}
                    </span>
                    <span class="notif-desc">{{ n.body }}</span>
                    <span class="notif-time">{{ formatRelative(n.createdAt) }}</span>
                  </span>
                </button>
              </div>
            </div>
          </el-popover>

          <el-dropdown
            trigger="click"
            @command="setLocale"
          >
            <button
              class="icon-btn"
              :aria-label="t('page.app-shell.switchLanguage')"
            >
              <el-icon :size="14">
                <Compass />
              </el-icon>
            </button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item
                  command="zh-CN"
                  :class="{ active: locale === 'zh-CN' }"
                >
                  {{ t("common.chinese") }}
                </el-dropdown-item>
                <el-dropdown-item
                  command="en"
                  :class="{ active: locale === 'en' }"
                >
                  {{ t("common.english") }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>

          <ThemeToggle />

          <el-dropdown
            v-if="user"
            trigger="click"
            @command="onUserCommand"
          >
            <button class="user-btn">
              <span class="user-avatar">{{ user.name.charAt(0) }}</span>
              <span class="hidden sm:inline-block user-meta">
                <span class="user-name">{{ user.name }}</span>
                <span class="user-role">{{ ROLE_BADGE[user.role] ?? user.role }}</span>
              </span>
            </button>
            <template #dropdown>
              <el-dropdown-menu>
                <div class="usermenu-head">
                  <div class="usermenu-name">
                    {{ user.name }}
                  </div>
                  <div class="usermenu-email">
                    {{ user.email }}
                  </div>
                  <span class="usermenu-role">{{ ROLE_BADGE[user.role] ?? user.role }}</span>
                </div>
                <el-dropdown-item command="/settings?tab=security">
                  <el-icon><CircleCheck /></el-icon> {{ t("page.app-shell.account") }}
                </el-dropdown-item>
                <el-dropdown-item
                  command="logout"
                  class="danger"
                >
                  <el-icon><SwitchButton /></el-icon> {{ t("page.app-shell.signOut") }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </header>

      <main class="content">
        <router-view />
      </main>
    </div>
  </div>
</template>

<style scoped src="./app-shell/app-shell.css"></style>
