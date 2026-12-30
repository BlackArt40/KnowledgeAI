<script setup lang="ts">
// 管理后台：默认首屏只展示核心指标（8 张统计卡）+ Provider 状态；
// 用户/系统配置、KB 监控、限流看板、收入趋势与安全审计收纳进默认折叠面板，
// 点击「更多管理项」按需展开。owner/admin（AppShell RouteGuard 兜底）。
import { ref } from "vue";
import { Coin, Odometer, RefreshRight, CreditCard, WarningFilled } from "@element-plus/icons-vue";
import type { SystemConfig } from "@/api/admin";
import { useAdminView } from "./admin/useAdminView";
import AdminUsersCard from "@/components/admin/AdminUsersCard.vue";
import AdminConfigCard from "@/components/admin/AdminConfigCard.vue";
import AdminAuditCard from "@/components/admin/AdminAuditCard.vue";

const {
  t, formatMoney, formatRelative, overview, kbs, config, providers, ratelimit, audit,
  auditAction, auditActor, loading, search, savingCfg, loadFailed, actionError, myId,
  myRole, ROLE_OPTIONS, refresh, toggleUserStatus, removeUser, patchConfig, toggle2FARole,
  searchAudit, clearAudit, filteredUsers, statusLabel, kbStatusLabel, rlKind, rlResetIn,
  statCards, planLabel, maxRev, noRevenue,
} = useAdminView();

const moreOpen = ref(false);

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
      <p>{{ t("page.app-shell.noNotifications") }}</p>
      <el-button
        :icon="RefreshRight"
        @click="loading = true; refresh()"
      >
        {{ t("common.retry") }}
      </el-button>
    </div>

    <template v-else>
      <div class="head">
        <span class="admin-badge">{{ t("page.admin.admin") }}</span>
        <h1>{{ t("page.app-shell.admin") }}</h1>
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

      <!-- Provider 状态（默认展开） -->
      <div class="card">
        <h2 class="card-title">
          <el-icon
            :size="14"
            class="title-ico"
          >
            <WarningFilled />
          </el-icon>
          {{ t("page.admin.providerStatus") }}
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
                >{{ p.enabled ? t("page.admin.enabled") : t("page.admin.demoMode") }}</span>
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

      <button
        type="button"
        class="admin-more-btn"
        data-testid="admin-more-toggle"
        :aria-expanded="moreOpen"
        @click="moreOpen = !moreOpen"
      >
        <span>{{ moreOpen ? "−" : "+" }}</span>
        <span>{{ t("page.admin.moreSections") }}</span>
      </button>

      <div
        v-if="moreOpen"
        class="admin-more-panel"
      >
        <!-- 收入趋势 -->
        <div class="card">
          <h2 class="card-title">
            <el-icon
              :size="14"
              class="title-ico"
            >
              <Coin />
            </el-icon>
            {{ t("page.admin.revenueTrend") }}
          </h2>
          <div class="rev-chart">
            <p
              v-if="noRevenue"
              class="rev-empty"
            >
              {{ t("page.admin.noRevenueDataYet") }}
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
            {{ t("page.admin.kbMonitor") }}
          </h2>
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t("page.admin.name") }}</th>
                <th>{{ t("page.admin.owner") }}</th>
                <th>{{ t("page.admin.documents") }}</th>
                <th>{{ t("page.admin.size") }}</th>
                <th>{{ t("page.admin.queries") }}</th>
                <th>{{ t("page.admin.status") }}</th>
                <th>{{ t("page.admin.updated") }}</th>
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
              {{ t("page.admin.rateLimitDashboard") }}
            </h2>
            <span
              class="badge"
              :class="ratelimit?.mode === 'redis' ? 'ok' : 'muted'"
            >{{ ratelimit?.mode === "redis" ? t("page.admin.redisDistributed") : t("page.admin.inMemorySingleInstance") }}</span>
          </div>
          <div class="cfg">
            <div
              v-if="ratelimit"
              class="rl-limits"
            >
              <div class="rl-limit">
                <div class="rl-label">
                  {{ t("page.admin.user") }}
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.base }}<span class="rl-unit">{{ t("page.admin.min") }}</span>
                </div>
              </div>
              <div class="rl-limit">
                <div class="rl-label">
                  {{ t("page.admin.anonymousIp") }}
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.anon }}<span class="rl-unit">{{ t("page.admin.min") }}</span>
                </div>
              </div>
              <div class="rl-limit">
                <div class="rl-label">
                  API Key
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.key }}<span class="rl-unit">{{ t("page.admin.min") }}</span>
                </div>
              </div>
              <div class="rl-limit">
                <div class="rl-label">
                  {{ t("page.admin.knowledgeBases") }}
                </div>
                <div class="rl-val">
                  {{ ratelimit.limits.kb }}<span class="rl-unit">{{ t("page.admin.min") }}</span>
                </div>
              </div>
            </div>
            <table class="tbl">
              <thead>
                <tr>
                  <th>{{ t("page.admin.dimension") }}</th>
                  <th>Key</th>
                  <th class="right">
                    {{ t("page.admin.currentLimit") }}
                  </th>
                  <th class="right">
                    {{ t("page.admin.remaining") }}
                  </th>
                  <th class="right">
                    {{ t("page.admin.reset") }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="(ratelimit?.live ?? []).length === 0">
                  <td
                    colspan="5"
                    class="empty-cell"
                  >
                    {{ t("page.admin.noRateLimitRecordsYetThey") }}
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
              {{ t("page.admin.refresh") }}
            </el-button>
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
      </div>
    </template>
  </div>
</template>

<style src="../styles/admin-view.css"></style>
<style scoped>
.provider-card .providers { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.admin-more-btn { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 8px; border: 1px solid hsl(var(--border)); background: hsl(var(--card)); color: hsl(var(--foreground)); font-size: 13px; cursor: pointer; }
.admin-more-btn:hover { border-color: hsl(var(--primary)); color: hsl(var(--primary)); }
.admin-more-panel { display: grid; gap: 16px; }
@media (max-width: 900px) { .provider-card .providers { grid-template-columns: 1fr; } }
</style>
