<script setup lang="ts">
// 管理后台：八张统计卡 + 收入趋势 + 用户列表（搜索/封禁·解封/删除）+ 系统配置
// （模型/上传限制/注册/维护模式/2FA 角色矩阵）+ KB 监控表 + 速率限制看板 +
// Provider 状态 + 安全审计（链完整性/action·actor 过滤）。owner/admin（AppShell
// routeGuard 兜底）。P1-5：数据加载与写操作在 ./useAdminView；写失败显示 actionError。
import { Coin, Odometer, RefreshRight, CreditCard } from "@element-plus/icons-vue";
import type { SystemConfig } from "@/api/admin";
import { useAdminView } from "./useAdminView";
import AdminUsersCard from "./AdminUsersCard.vue";
import AdminConfigCard from "./AdminConfigCard.vue";
import AdminAuditCard from "./AdminAuditCard.vue";

const {
  t, formatMoney, formatRelative, overview, kbs, config, providers, ratelimit, audit,
  auditAction, auditActor, loading, search, savingCfg, loadFailed, actionError, myId,
  myRole, ROLE_OPTIONS, refresh, toggleUserStatus, removeUser, patchConfig, toggle2FARole,
  searchAudit, clearAudit, filteredUsers, statusLabel, kbStatusLabel, rlKind, rlResetIn,
  statCards, planLabel, maxRev, noRevenue,
} = useAdminView();

function updateConfig(next: SystemConfig) {
  config.value = next;
}
</script>

<template>
  <div class="admin-page">
    <!-- 加载 / 失败 -->
    <template v-if="loading">
      <div class="sk" />
      <div class="sk-grid">
        <div
          v-for="i in 8"
          :key="i"
          class="sk small"
        />
      </div>
      <div class="sk tall" />
    </template>
    <div
      v-else-if="loadFailed"
      class="fail"
    >
      <p>{{ t("page.app-shell.s4") }}</p>
      <el-button
        :icon="RefreshRight"
        @click="loading = true; refresh()"
      >
        {{ t("common.retry") }}
      </el-button>
    </div>

    <template v-else>
      <div class="head">
        <span class="admin-badge">{{ t("page.admin.s84") }}</span>
        <h1>{{ t("page.app-shell.s17") }}</h1>
      </div>

      <p
        v-if="actionError"
        class="action-error"
        role="alert"
      >
        <span>{{ actionError }}</span>
        <button
          type="button"
          class="action-error-close"
          :aria-label="t('common.close')"
          @click="actionError = null"
        >
          ×
        </button>
      </p>

      <!-- 统计卡 -->
      <div class="cards">
        <div
          v-for="s in statCards"
          :key="s.label"
          class="stat"
        >
          <div class="stat-head">
            <span
              class="stat-icon"
              :class="['tint', s.tint]"
            >
              <el-icon :size="18">
                <component :is="s.icon" />
              </el-icon>
            </span>
          </div>
          <p class="stat-value">
            {{ s.value }}
          </p>
          <p class="stat-label">
            {{ s.label }}
          </p>
        </div>
      </div>

      <!-- 收入趋势 -->
      <div class="card">
        <h2 class="card-title">
          <el-icon
            :size="14"
            class="title-ico"
          >
            <Coin />
          </el-icon>
          {{ t("page.admin.s0") }}
        </h2>
        <div class="rev-chart">
          <p
            v-if="noRevenue"
            class="rev-empty"
          >
            {{ t("page.admin.s77") }}
          </p>
          <div
            v-for="r in overview!.revenueTrend"
            :key="r.month"
            class="rev-col"
          >
            <div class="rev-bar-wrap">
              <div
                class="rev-bar"
                :style="{ height: `${(r.revenue / maxRev) * 100}%` }"
                :title="formatMoney(r.revenue)"
              />
            </div>
            <span class="rev-month">{{ r.month }}</span>
          </div>
        </div>
      </div>

      <div class="two-col">
        <AdminUsersCard
          v-model:search="search"
          :users="filteredUsers"
          :my-role="myRole"
          :my-id="myId"
          :format-relative="formatRelative"
          :plan-label="planLabel"
          :status-label="statusLabel"
          @toggle-status="toggleUserStatus"
          @remove="removeUser"
        />
        <AdminConfigCard
          :config="config!"
          :saving-cfg="savingCfg"
          :role-options="ROLE_OPTIONS"
          :patch-config="patchConfig"
          :toggle-role="toggle2FARole"
          @update:config="updateConfig"
        />
      </div>

      <!-- KB 监控 -->
      <div class="card">
        <h2 class="card-title">
          <el-icon
            :size="14"
            class="title-ico"
          >
            <Odometer />
          </el-icon>
          {{ t("page.admin.s3") }}
        </h2>
        <table class="tbl">
          <thead>
            <tr>
              <th>{{ t("page.admin.s83") }}</th>
              <th>{{ t("page.admin.s23") }}</th>
              <th>{{ t("page.admin.s24") }}</th>
              <th>{{ t("page.admin.s25") }}</th>
              <th>{{ t("page.admin.s26") }}</th>
              <th>{{ t("page.admin.s8") }}</th>
              <th>{{ t("page.admin.s27") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="kb in kbs"
              :key="kb.id"
            >
              <td class="u-name">
                {{ kb.name }}
              </td>
              <td class="muted-cell">
                {{ kb.owner }}
              </td>
              <td class="num">
                {{ kb.docs }}
              </td>
              <td class="muted-cell">
                {{ kb.size }}
              </td>
              <td class="num">
                {{ kb.queries.toLocaleString() }}
              </td>
              <td>
                <span
                  class="badge"
                  :class="kb.status === 'ready' ? 'ok' : kb.status === 'processing' ? 'warn' : 'bad'"
                >{{ kbStatusLabel()[kb.status] }}</span>
              </td>
              <td class="muted-cell">
                {{ formatRelative(kb.updatedAt) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="two-col">
        <!-- 速率限制 -->
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">
              <el-icon
                :size="14"
                class="title-ico"
              >
                <CreditCard />
              </el-icon>
              {{ t("page.admin.s4") }}
            </h2>
            <span
              class="badge"
              :class="ratelimit?.mode === 'redis' ? 'ok' : 'muted'"
            >{{ ratelimit?.mode === "redis" ? t("page.admin.s58") : t("page.admin.s59") }}</span>
          </div>
          <div class="cfg">
            <div
              v-if="ratelimit"
              class="rl-limits"
            >
              <div class="rl-limit">
                <div class="rl-label">
                  {{ t("page.admin.s80") }}
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.base }}<span class="rl-unit">{{ t("page.admin.s29") }}</span>
                </div>
              </div>
              <div class="rl-limit">
                <div class="rl-label">
                  {{ t("page.admin.s60") }}
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.anon }}<span class="rl-unit">{{ t("page.admin.s29") }}</span>
                </div>
              </div>
              <div class="rl-limit">
                <div class="rl-label">
                  API Key
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.key }}<span class="rl-unit">{{ t("page.admin.s29") }}</span>
                </div>
              </div>
              <div class="rl-limit">
                <div class="rl-label">
                  {{ t("page.admin.s82") }}
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.kb }}<span class="rl-unit">{{ t("page.admin.s29") }}</span>
                </div>
              </div>
            </div>
            <table class="tbl">
              <thead>
                <tr>
                  <th>{{ t("page.admin.s30") }}</th>
                  <th>Key</th>
                  <th class="right">
                    {{ t("page.admin.s31") }}
                  </th>
                  <th class="right">
                    {{ t("page.admin.s32") }}
                  </th>
                  <th class="right">
                    {{ t("page.admin.s33") }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="(ratelimit?.live ?? []).length === 0">
                  <td
                    colspan="5"
                    class="empty-cell"
                  >
                    {{ t("page.admin.s73") }}
                  </td>
                </tr>
                <tr
                  v-for="s in (ratelimit?.live ?? []).slice(0, 12)"
                  :key="s.key"
                >
                  <td>
                    <span
                      class="badge"
                      :class="rlKind(s.kind).cls"
                    >{{ rlKind(s.kind).label }}</span>
                  </td>
                  <td
                    class="mono-cell"
                    :title="s.key"
                  >
                    {{ s.key }}
                  </td>
                  <td class="right num">
                    {{ s.count }}<span class="muted-cell">/{{ s.limit }}</span>
                  </td>
                  <td class="right">
                    <span
                      class="badge"
                      :class="s.remaining <= 0 ? 'bad' : s.remaining / s.limit < 0.2 ? 'warn' : 'muted'"
                    >{{ s.remaining }}</span>
                  </td>
                  <td class="right muted-cell num">
                    {{ rlResetIn(s.resetAt) }}
                  </td>
                </tr>
              </tbody>
            </table>
            <el-button
              size="small"
              class="refresh-btn"
              :icon="RefreshRight"
              @click="refresh"
            >
              {{ t("page.admin.s74") }}
            </el-button>
          </div>
        </div>

        <!-- Provider 状态 -->
        <div class="card">
          <h2 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <WarningFilled />
            </el-icon>
            {{ t("page.admin.s5") }}
          </h2>
          <div class="providers">
            <div
              v-for="p in providers"
              :key="p.id"
              class="provider"
            >
              <div class="p-main">
                <div class="p-head">
                  <span class="p-label">{{ p.label }}</span>
                  <span
                    class="badge"
                    :class="p.enabled ? 'ok' : 'muted'"
                  >{{ p.enabled ? t("page.admin.s61") : t("page.admin.s62") }}</span>
                </div>
                <p
                  class="p-detail"
                  :title="p.detail"
                >
                  {{ p.detail }}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <AdminAuditCard
        v-model:audit-action="auditAction"
        v-model:audit-actor="auditActor"
        :audit="audit"
        :format-relative="formatRelative"
        @search="searchAudit"
        @clear="clearAudit"
      />
    </template>
  </div>
</template>

<style src="../styles/admin-view.css"></style>
