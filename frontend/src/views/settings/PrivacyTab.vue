<script setup lang="ts">
import { ref } from "vue";
import { useTranslation } from "i18next-vue";
import { patchPrivacy, type SecurityState } from "@/api/security";
import { errorMessage } from "@/api/client";

const { t } = useTranslation();
const props = defineProps<{ privacy: SecurityState["privacy"] }>();
const emit = defineEmits<{ changed: []; delete: [] }>();
/** 开关/保留期保存失败提示（P1-4：不再静默；失败后仍 emit changed 让父级重拉回滚显示） */
const actionError = ref<string | null>(null);

async function patch(patch: Record<string, unknown>) {
  actionError.value = null;
  try {
    await patchPrivacy(patch);
  } catch (e) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
  emit("changed");
}
function exportData() {
  window.open("/api/security/export", "_blank");
}
</script>

<template>
  <div class="space">
    <p
      v-if="actionError"
      class="action-error"
      role="alert"
    >
      {{ actionError }}
    </p>
    <div class="card">
      <div class="card-head">
        <h2>{{ t("page.settings.dataAndPrivacySettings") }}</h2>
      </div>
      <div class="card-body">
        <div class="pref-row">
          <div>
            <p class="pref-label">
              {{ t("page.settings.usageAnalytics") }}
            </p>
            <p class="hint">
              {{ t("page.settings.allowAnonymousUsageDataToImprove") }}
            </p>
          </div>
          <el-switch
            :model-value="props.privacy.analytics"
            :aria-label="t('page.settings.usageAnalytics')"
            @update:model-value="(v: string | number | boolean) => patch({ analytics: !!v })"
          />
        </div>
        <div class="pref-row">
          <div>
            <p class="pref-label">
              {{ t("page.settings.crashReports") }}
            </p>
            <p class="hint">
              {{ t("page.settings.automaticallyReportErrorsToHelpFix") }}
            </p>
          </div>
          <el-switch
            :model-value="props.privacy.crashReports"
            :aria-label="t('page.settings.crashReports')"
            @update:model-value="(v: string | number | boolean) => patch({ crashReports: !!v })"
          />
        </div>
        <div class="pref-row">
          <div>
            <p class="pref-label">
              {{ t("page.settings.dataForModelTraining") }}
            </p>
            <p class="hint">
              {{ t("page.settings.allowDesensitizedDataToImproveAi") }}
            </p>
          </div>
          <el-switch
            :model-value="props.privacy.trainingOptIn"
            :aria-label="t('page.settings.dataForModelTraining')"
            @update:model-value="(v: string | number | boolean) => patch({ trainingOptIn: !!v })"
          />
        </div>
        <div class="divider" />
        <div class="pref-row">
          <div>
            <p class="pref-label">
              {{ t("page.settings.dataRetentionPeriod") }}
            </p>
            <p class="hint">
              {{ t("page.settings.conversationsAndLogsOlderThanThis") }}
            </p>
          </div>
          <el-select
            :model-value="String(props.privacy.dataRetentionDays)"
            style="width: 120px"
            :aria-label="t('page.settings.dataRetentionPeriod')"
            @update:model-value="(v: string | number | boolean) => patch({ dataRetentionDays: Number(v) })"
          >
            <el-option
              value="30"
              :label="t('page.settings.n30Days')"
            />
            <el-option
              value="60"
              :label="t('page.settings.n60Days')"
            />
            <el-option
              value="90"
              :label="t('page.settings.n90Days')"
            />
            <el-option
              value="180"
              :label="t('page.settings.n180Days')"
            />
            <el-option
              value="365"
              :label="t('page.settings.n365Days')"
            />
          </el-select>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>{{ t("page.settings.gdprDataRights") }}</h2>
      </div>
      <div class="card-body">
        <p class="hint">
          {{ t("page.settings.underTheGdprGeneralDataProtection") }}
        </p>
        <div class="btns">
          <el-button @click="exportData">
            {{ t("page.settings.exportMyData") }}
          </el-button>
          <el-button
            type="danger"
            @click="emit('delete')"
          >
            {{ t("page.settings.deleteAccountAndData") }}
          </el-button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../settings.css"></style>
