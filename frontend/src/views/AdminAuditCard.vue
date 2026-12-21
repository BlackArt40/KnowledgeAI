<script setup lang="ts">
// 管理后台安全审计卡（P1-5：从 AdminView.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { Document } from "@element-plus/icons-vue";
import type { AuditResponse } from "@/api/admin";

defineProps<{
  audit: AuditResponse | null;
  formatRelative: (ts: number) => string;
}>();
const auditAction = defineModel<string>("auditAction", { required: true });
const auditActor = defineModel<string>("auditActor", { required: true });
const emit = defineEmits<{ search: []; clear: [] }>();
const { t } = useTranslation();
</script>

<template>
  <!-- 安全审计 -->
  <div class="card">
    <div class="card-head">
      <h2 class="card-title">
        <el-icon
          :size="14"
          class="title-ico"
        >
          <Document />
        </el-icon>
        {{ t("page.admin.auditLog") }}
      </h2>
      <div class="audit-badges">
        <span
          class="badge"
          :class="audit?.chainValid ? 'ok' : 'bad'"
        >{{ audit?.chainValid ? t("page.admin.hashChainIntact") : t("page.admin.chainCheckFailed") }}</span>
        <span class="badge muted">{{ t("page.admin.total", { count: audit?.total ?? 0 }) }}</span>
      </div>
    </div>
    <div class="cfg">
      <div class="audit-filters">
        <el-input
          v-model="auditAction"
          :aria-label="t('page.admin.filterByActionExampleKbDelete')"
          size="small"
          class="audit-input"
          :placeholder="t('page.admin.filterByActionExampleKbDelete')"
        />
        <el-input
          v-model="auditActor"
          :aria-label="t('page.admin.filterByActor')"
          size="small"
          class="audit-input narrow"
          :placeholder="t('page.admin.filterByActor')"
        />
        <el-button
          size="small"
          @click="emit('search')"
        >
          {{ t("page.admin.search") }}
        </el-button>
        <el-button
          size="small"
          text
          @click="emit('clear')"
        >
          {{ t("page.admin.reset") }}
        </el-button>
      </div>
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t("page.admin.time") }}</th>
            <th>{{ t("page.admin.actor") }}</th>
            <th>{{ t("page.admin.action") }}</th>
            <th>{{ t("page.admin.target") }}</th>
            <th>{{ t("page.admin.detail") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="(audit?.audit ?? []).length === 0">
            <td
              colspan="5"
              class="empty-cell"
            >
              {{ t("page.admin.noAuditRecords") }}
            </td>
          </tr>
          <tr
            v-for="e in (audit?.audit ?? []).slice(0, 30)"
            :key="e.id"
          >
            <td class="muted-cell nowrap">
              {{ formatRelative(e.createdAt) }}
            </td>
            <td class="u-mail">
              {{ e.actor }}
            </td>
            <td>
              <span class="badge muted mono">{{ e.action }}</span>
            </td>
            <td class="u-mail">
              {{ e.target }}
            </td>
            <td
              class="muted-cell detail-cell"
              :title="e.detail"
            >
              {{ e.detail }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
