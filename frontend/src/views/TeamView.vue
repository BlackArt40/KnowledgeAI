<script setup lang="ts">
// 团队页：统计卡 + 成员表（邀请/改角色/移除）+ 共享 KB 权限编辑 + 成员级授权
// + 权限矩阵 + 审计日志；角色能力来自后端 /api/team（permissions / matrix），
// 前端不再硬编码角色。P1-5：数据加载/写操作/活动流在 ./useTeamView。
import { Check, CircleCheck, Message, Star, User } from "@element-plus/icons-vue";
import { formatRelative } from "@kai/shared/format";
import WorkspaceMembersCard from "@/components/team/WorkspaceMembersCard.vue";
import { useTeamView } from "./useTeamView";

const {
  t, data, loading, me, inviteOpen, inviteEmail, inviteRole, inviteBusy, inviteError,
  inviteLink, actionError, roleDialogRow, roleError, ROLE_BADGE, ROLES,
  ACCESS_LEVELS, CAPS, canManage, canInvite, canManageTarget,
  assignableRoles, roleDialogMembers, roleDialogOpen, canEditKbAccess, accessLabel,
  ACTIVITY_FILTERS, activity, activityCategory, activityQuery, activityCounts,
  activityTotal, activityLoading, activityError, exportingActivity,
  activityAllCount, activityAction, loadActivity, selectActivityCategory, exportActivity,
  openInvite, submitInvite, changeRole, remove, changeKbAccess, openRoleDialog,
  changeMemberRole,
} = useTeamView();
</script>

<template>
  <div class="wrap">
    <div class="head">
      <div>
        <h2>{{ t("page.team.tabMembers") }}</h2>
        <p class="sub">
          {{ t("page.invite-dialog.s1") }}
        </p>
      </div>
      <el-button
        v-if="canInvite"
        type="primary"
        @click="openInvite"
      >
        {{ t("page.invite-dialog.s0") }}
      </el-button>
    </div>

    <div
      v-if="loading"
      class="sk"
      style="height: 260px"
    />
    <template v-else-if="data">
      <div class="stats">
        <div class="card stat">
          <span class="stat-icon"><el-icon :size="16"><User /></el-icon></span>
          <span class="v">{{ data.stats.total }}</span><span class="l">{{ t("page.team.member") }}</span>
        </div>
        <div class="card stat">
          <span class="stat-icon"><el-icon :size="16"><CircleCheck /></el-icon></span>
          <span class="v">{{ data.stats.active }}</span><span class="l">{{ t("page.team.online") }}</span>
        </div>
        <div class="card stat">
          <span class="stat-icon"><el-icon :size="16"><Message /></el-icon></span>
          <span class="v">{{ data.stats.invited }}</span><span class="l">{{ t("page.team.invited") }}</span>
        </div>
        <div class="card stat">
          <span class="stat-icon"><el-icon :size="16"><Star /></el-icon></span>
          <span class="v">{{ data.stats.owners }}</span><span class="l">Owner</span>
        </div>
      </div>

      <p
        v-if="actionError"
        class="err"
      >
        {{ actionError }}
      </p>

      <WorkspaceMembersCard :me-email="me?.email" />

      <div class="card">
        <div class="card-head">
          <h3>{{ t("page.team.tabMembers") }}</h3>
        </div>
        <div class="card-body">
          <div
            v-for="m in data.members"
            :key="m.id"
            class="member"
          >
            <span class="avatar">{{ (m.name || m.email || "?").charAt(0).toUpperCase() }}</span>
            <span class="m-main">
              <span class="m-name">
                {{ m.name }}
                <span
                  v-if="m.id === me?.id"
                  class="m-email"
                >{{ t("page.team.selfMarker") }}</span>
                <span
                  v-if="m.status === 'invited'"
                  class="badge warn"
                >{{ t("page.team.invited") }}</span>
              </span>
              <span class="m-email">{{ m.email }}</span>
            </span>
            <template v-if="canManageTarget(m)">
              <el-select
                :model-value="m.role"
                size="small"
                style="width: 110px"
                :aria-label="`${m.name || m.email} ${t('page.team.role')}`"
                @update:model-value="(v: string) => changeRole(m.id, v)"
              >
                <el-option
                  v-for="r in assignableRoles"
                  :key="r"
                  :value="r"
                  :label="ROLE_BADGE[r]"
                />
              </el-select>
              <el-button
                size="small"
                text
                type="danger"
                @click="remove(m.id)"
              >
                {{ t("common.delete") }}
              </el-button>
            </template>
            <span
              v-else
              class="badge"
            >{{ ROLE_BADGE[m.role] ?? m.role }}</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>{{ t("page.team.tabShared") }}</h3>
        </div>
        <div class="card-body">
          <div
            v-if="data.sharedKbs.length === 0"
            class="hint"
            style="padding: 16px 0; text-align: center"
          >
            {{ t("page.team.noAudit") }}
          </div>
          <div
            v-for="row in data.sharedKbs"
            :key="row.kbId"
            class="kb-row"
          >
            <span class="m-main">
              <span class="m-name">
                {{ row.kbName }}
                <span
                  v-if="row.isOwner"
                  class="badge"
                >{{ t("page.team.mineMarker") }}</span>
              </span>
              <span class="m-email">{{ row.ownerName }} · {{ row.docs }} {{ t("page.document-list.s1") }}</span>
            </span>
            <el-select
              v-if="canEditKbAccess(row)"
              :model-value="row.access"
              size="small"
              style="width: 140px"
              :aria-label="`${row.kbName} ${t('page.team.setSharedAccess')}`"
              @update:model-value="(v: string) => changeKbAccess(row, v)"
            >
              <el-option
                v-for="a in ACCESS_LEVELS"
                :key="a"
                :value="a"
                :label="accessLabel(a)"
              />
            </el-select>
            <span
              v-else
              class="badge"
            >{{ accessLabel(row.access) }}</span>
            <el-button
              v-if="row.isOwner"
              size="small"
              text
              @click="openRoleDialog(row)"
            >
              {{ t("page.team.memberPermLabel") }}
            </el-button>
            <span
              v-else
              class="m-email"
            >{{ t("page.team.s28", { count: row.memberRoleCount }) }}</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>{{ t("page.team.tabMatrix") }}</h3>
          <p class="sub matrix-hint">
            {{ t("page.team.matrixHint") }}
          </p>
        </div>
        <div class="card-body">
          <div class="matrix">
            <div class="matrix-row matrix-head">
              <span class="matrix-cap">{{ t("page.team.capability") }}</span>
              <span
                v-for="r in ROLES"
                :key="r"
                class="matrix-role"
              >{{ ROLE_BADGE[r] }}</span>
            </div>
            <div
              v-for="cap in CAPS"
              :key="cap.key"
              class="matrix-row"
            >
              <span class="matrix-cap">{{ t(cap.label) }}</span>
              <span
                v-for="r in ROLES"
                :key="r"
                class="matrix-cell"
              >
                <el-icon
                  v-if="data.matrix?.[r]?.includes(cap.key)"
                  class="matrix-yes"
                >
                  <Check />
                </el-icon>
                <span
                  v-else
                  class="matrix-no"
                >—</span>
              </span>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="canManage"
        class="card"
      >
        <div class="card-head between">
          <div>
            <h3>{{ t("page.team.activityTitle") }}</h3>
            <p class="sub activity-hint">
              {{ t("page.team.activityHint") }}
            </p>
          </div>
          <el-button
            size="small"
            :loading="exportingActivity"
            @click="exportActivity"
          >
            {{ t("page.team.exportCsv") }}
          </el-button>
        </div>
        <div class="card-body">
          <div class="activity-filters">
            <button
              v-for="c in ACTIVITY_FILTERS"
              :key="c.key"
              type="button"
              class="activity-chip"
              :class="{ active: activityCategory === c.key }"
              @click="selectActivityCategory(c.key)"
            >
              {{ t(c.label) }}
              <span class="activity-chip-count">
                {{ c.key === "all" ? activityAllCount : activityCounts[c.key] }}
              </span>
            </button>
            <el-input
              v-model="activityQuery"
              class="activity-search"
              size="small"
              clearable
              :placeholder="t('page.team.activitySearch')"
              @keyup.enter="loadActivity()"
              @clear="loadActivity()"
            />
          </div>

          <p
            v-if="activityError"
            class="err"
          >
            {{ activityError }}
          </p>

          <div
            v-if="activityLoading && activity.length === 0"
            class="sk"
            style="height: 120px"
          />
          <div
            v-else-if="activity.length === 0"
            class="hint activity-empty"
          >
            {{ t("page.team.noAudit") }}
          </div>
          <div
            v-else
            class="activity-list kai-scroll"
            tabindex="0"
          >
            <div
              v-for="a in activity"
              :key="a.id"
              class="activity-row"
            >
              <span class="badge activity-badge">{{ t(`page.team.cat${a.category.charAt(0).toUpperCase() + a.category.slice(1)}`) }}</span>
              <span class="activity-main">
                <span class="activity-line">
                  <strong>{{ a.actor }}</strong>
                  <span v-if="a.target"> → {{ a.target }}</span>
                </span>
                <span class="activity-detail">
                  {{ activityAction(a) }}<template v-if="a.detail"> · {{ a.detail }}</template>
                </span>
              </span>
              <span class="activity-time">{{ formatRelative(a.createdAt) }}</span>
            </div>
          </div>

          <div
            v-if="activity.length < activityTotal"
            class="activity-more"
          >
            <el-button
              size="small"
              text
              :loading="activityLoading"
              @click="loadActivity(false)"
            >
              {{ t("page.team.loadMore") }}
            </el-button>
          </div>
        </div>
      </div>
    </template>

    <el-dialog
      v-model="roleDialogOpen"
      :title="t('page.team.setSharedAccess')"
      width="460px"
    >
      <p class="hint">
        {{ t("page.team.memberRoleHint") }}
      </p>
      <div
        v-for="m in roleDialogMembers"
        :key="m.id"
        class="member"
      >
        <span class="avatar">{{ (m.name || m.email || "?").charAt(0).toUpperCase() }}</span>
        <span class="m-main">
          <span class="m-name">{{ m.name }}</span>
          <span class="m-email">{{ m.email }}</span>
        </span>
        <el-select
          :model-value="roleDialogRow?.memberRoles?.[m.email] ?? ''"
          size="small"
          style="width: 140px"
          :aria-label="`${m.name || m.email} ${t('page.team.memberPermLabel')}`"
          @update:model-value="(v: string) => changeMemberRole(m.email, v)"
        >
          <el-option
            value=""
            :label="t('page.team.inherit')"
          />
          <el-option
            value="editor"
            label="Editor"
          />
          <el-option
            value="viewer"
            label="Viewer"
          />
        </el-select>
      </div>
      <p
        v-if="roleError"
        class="err"
      >
        {{ roleError }}
      </p>
    </el-dialog>

    <el-dialog
      v-model="inviteOpen"
      :title="t('page.invite-dialog.s0')"
      width="400px"
      @closed="inviteError = null"
    >
      <div class="form">
        <label class="field">
          <span class="label">{{ t("page.invite-dialog.s3") }}</span>
          <el-input
            v-model="inviteEmail"
            type="email"
            placeholder="member@company.com"
            required
          />
        </label>
        <label class="field">
          <span class="label">{{ t("page.invite-dialog.s4") }}</span>
          <el-select
            v-model="inviteRole"
            style="width: 100%"
          >
            <el-option
              v-for="r in assignableRoles"
              :key="r"
              :value="r"
              :label="ROLE_BADGE[r]"
            />
          </el-select>
        </label>
        <p
          v-if="inviteError"
          class="err"
        >
          {{ inviteError }}
        </p>
        <label
          v-if="inviteLink"
          class="field"
        >
          <span class="label">{{ t("page.team.inviteLinkHint") }}</span>
          <el-input
            :model-value="inviteLink"
            readonly
            size="small"
          />
        </label>
      </div>
      <template #footer>
        <el-button @click="inviteOpen = false">
          {{ t("common.cancel") }}
        </el-button>
        <el-button
          type="primary"
          :loading="inviteBusy"
          @click="submitInvite"
        >
          {{ t("page.invite-dialog.s0") }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.wrap {
  max-width: 64rem;
  margin: 0 auto;
  display: grid;
  gap: 16px;
}
.wrap > * {
  min-width: 0;
}
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.head h2 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
}
.stats {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (min-width: 640px) {
  .stats {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
.stat {
  padding: 16px 18px;
  display: grid;
  gap: 2px;
}
.stat-icon {
  display: inline-flex;
  height: 32px;
  width: 32px;
  align-items: center;
  justify-content: center;
  margin-bottom: 6px;
  border-radius: 9px;
  background: hsl(var(--primary) / 0.1);
  color: hsl(var(--primary));
}
.v {
  font-size: 22px;
  font-weight: 700;
}
.l {
  font-size: 12px;
  color: hsl(var(--muted-foreground));
}
.card-head {
  padding: 14px 20px 0;
}
.card-head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.card-body {
  padding: 10px 20px 16px;
}
.member {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid hsl(var(--border));
}
.member:last-child {
  border-bottom: 0;
}
.avatar {
  display: flex;
  height: 34px;
  width: 34px;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  background: linear-gradient(135deg, hsl(var(--brand-from)), hsl(var(--brand-to)));
  color: #fff;
  font-size: 13px;
  font-weight: 600;
}
.m-main {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 1px;
}
.m-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-weight: 500;
}
.m-email {
  font-size: 12px;
  color: hsl(var(--muted-foreground));
}
.badge { padding: 2px 8px; background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); }

.kb-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid hsl(var(--border));
}
.kb-row:last-child {
  border-bottom: 0;
}
.activity-hint { margin: 4px 0 0; }
.activity-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.activity-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius-full);
  background: transparent;
  color: hsl(var(--muted-foreground));
  font-size: 12px;
  cursor: pointer;
}
.activity-chip:hover { background: hsl(var(--muted)); }
.activity-chip.active {
  border-color: hsl(var(--primary) / 0.35);
  background: hsl(var(--primary) / 0.1);
  color: hsl(var(--primary));
}
.activity-chip-count {
  font-variant-numeric: tabular-nums;
  /* 之前用 opacity 0.7 做弱化：12px 主色数字落回 3.07:1（axe serious）。 */
}
.activity-search { width: 200px; margin-left: auto; }
.activity-list {
  max-height: 320px;
  overflow-y: auto;
}
.activity-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 1px solid hsl(var(--border));
  font-size: 12px;
}
.activity-row:last-child { border-bottom: 0; }
.activity-badge { flex-shrink: 0; }
.activity-main {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.activity-line {
  color: hsl(var(--foreground));
  font-size: 13px;
}
.activity-detail {
  color: hsl(var(--muted-foreground));
  overflow-wrap: anywhere;
}
.activity-time {
  flex-shrink: 0;
  color: hsl(var(--muted-foreground));
}
.activity-more {
  display: flex;
  justify-content: center;
  padding-top: 8px;
}
.activity-empty { padding: 16px 0; text-align: center; }
@media (max-width: 640px) {
  .activity-search { width: 100%; margin-left: 0; }
}
.form {
  display: grid;
  gap: 14px;
}
.field {
  display: grid;
  gap: 6px;
}
.label {
  font-size: 13px;
  font-weight: 500;
}
.hint { font-size: 13px; }
.matrix-hint { margin: 4px 0 0; }

.matrix {
  display: grid;
  gap: 2px;
}
.matrix-row {
  display: grid;
  grid-template-columns: minmax(130px, 1fr) repeat(4, minmax(56px, 72px));
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  border-bottom: 1px solid hsl(var(--border));
}
.matrix-row:last-child {
  border-bottom: 0;
}
.matrix-head {
  font-size: 12px;
  font-weight: 600;
  color: hsl(var(--muted-foreground));
}
.matrix-cap {
  font-size: 13px;
}
.matrix-role,
.matrix-cell {
  text-align: center;
}
.matrix-yes {
  color: hsl(var(--primary));
}
.matrix-no {
  color: hsl(var(--muted-foreground));
}

.err {
  margin: 0;
  font-size: 13px;
  color: hsl(var(--destructive));
}
</style>
