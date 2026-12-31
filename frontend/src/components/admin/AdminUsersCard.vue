<script setup lang="ts">
// 管理后台用户列表卡（从 AdminView.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { User, Search, CircleCheck, WarningFilled, Delete } from "@element-plus/icons-vue";
import type { AdminUser } from "@/api/admin";

defineProps<{
  users: AdminUser[];
  search: string;
  myRole: string;
  myId: string;
  formatRelative: (ts: number) => string;
  planLabel: (plan: string) => string;
  statusLabel: () => Record<string, string>;
}>();
const emit = defineEmits<{
  "update:search": [string];
  "toggle-status": [id: string, status: "active" | "banned"];
  remove: [user: AdminUser];
}>();
const { t } = useTranslation();
</script>

<template>
  <!-- 用户列表 -->
  <div class="card wide">
    <div class="card-head">
      <h2 class="card-title">
        <el-icon
          :size="14"
          class="title-ico"
        >
          <User />
        </el-icon>
        {{ t("page.admin.users") }}
      </h2>
      <div class="search-box">
        <el-icon
          :size="12"
          class="search-ico"
        >
          <Search />
        </el-icon>
        <input
          :model-value="search"
          class="search-input"
          :placeholder="t('page.admin.searchUsers')"
          :aria-label="t('page.admin.searchUsers')"
          @update:model-value="emit('update:search', $event)"
        >
      </div>
    </div>
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ t("page.admin.user") }}</th>
          <th>{{ t("page.admin.plan") }}</th>
          <th>{{ t("page.admin.knowledgeBases") }}</th>
          <th>{{ t("page.admin.recentlyActive") }}</th>
          <th>{{ t("page.admin.status") }}</th>
          <th class="right">
            {{ t("page.admin.actions") }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="u in users.slice(0, 12)"
          :key="u.id"
        >
          <td>
            <div class="u-name">
              {{ u.name }}
            </div>
            <div class="u-mail">
              {{ u.email }}
            </div>
          </td>
          <td>
            <span
              class="badge"
              :class="u.plan === 'enterprise' ? 'primary' : u.plan === 'pro' ? 'muted' : 'outline'"
            >{{ planLabel(u.plan) }}</span>
          </td>
          <td class="num">
            {{ u.kbs }}
          </td>
          <td class="muted-cell">
            {{ formatRelative(u.lastActive) }}
          </td>
          <td>
            <span
              class="badge"
              :class="u.status === 'active' ? 'ok' : 'bad'"
            >{{ statusLabel()[u.status] }}</span>
          </td>
          <td class="right">
            <el-button
              v-if="u.status === 'banned'"
              size="small"
              plain
              class="ok-btn"
              :icon="CircleCheck"
              @click="emit('toggle-status', u.id, 'active')"
            >
              {{ t("page.admin.unban") }}
            </el-button>
            <el-button
              v-else
              size="small"
              type="danger"
              plain
              class="danger-btn"
              :icon="WarningFilled"
              @click="emit('toggle-status', u.id, 'banned')"
            >
              {{ t("page.admin.ban") }}
            </el-button>
            <el-button
              v-if="myRole === 'owner' && u.role !== 'owner' && u.id !== myId"
              size="small"
              type="danger"
              plain
              :icon="Delete"
              class="danger-btn"
              @click="emit('remove', u)"
            >
              {{ t("page.admin.deleteAccount") }}
            </el-button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
