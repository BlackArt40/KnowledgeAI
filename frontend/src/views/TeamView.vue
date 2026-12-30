<script setup lang="ts">
// 团队页：统计卡 + 成员表（邀请/改角色/移除）+ 共享 KB 权限编辑 + 成员级授权
// + 权限矩阵 + 审计日志；角色能力来自后端 /api/team（permissions / matrix），
// 前端不再硬编码角色。数据加载/写操作/活动流在 ./team/useTeamView。
import { Check, CircleCheck, Message, Star, User } from "@element-plus/icons-vue";
import { formatRelative } from "@kai/shared/format";
import WorkspaceMembersCard from "@/components/team/WorkspaceMembersCard.vue";
import TeamInviteDialog from "@/components/team/TeamInviteDialog.vue";
import { useTeamView } from "./team/useTeamView";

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
          {{ t("page.invite-dialog.inviteNewMembersByEmailAnd") }}
        </p>
      </div>
      <el-button
        v-if="canInvite"
        type="primary"
        @click="openInvite"
      >
        {{ t("page.invite-dialog.inviteMember") }}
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
                @update:model-value="(v: string) => changeRole(m.email, v)"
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
                @click="remove(m.email)"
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
              <span class="m-email">{{ row.ownerName }} · {{ row.docs }} {{ t("page.document-list.docs") }}</span>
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
            >{{ t("page.team.memberSWithEditAccess", { count: row.memberRoleCount }) }}</span>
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

    <TeamInviteDialog
      :open="inviteOpen"
      :email="inviteEmail"
      :role="inviteRole"
      :busy="inviteBusy"
      :error="inviteError"
      :link="inviteLink"
      :assignable-roles="assignableRoles"
      :role-badge="ROLE_BADGE"
      @update:open="inviteOpen = $event"
      @update:email="inviteEmail = $event"
      @update:role="inviteRole = $event"
      @submit="submitInvite"
      @clear-error="inviteError = null"
    />
  </div>
</template>

<style scoped src="../styles/team-view.css"></style>
