<script setup lang="ts">
// 管理后台系统配置卡（P1-5：从 AdminView.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { Setting } from "@element-plus/icons-vue";
import type { SystemConfig } from "@/api/admin";

const props = defineProps<{
  config: SystemConfig;
  savingCfg: boolean;
  roleOptions: { role: string; label: string }[];
  patchConfig: (patch: Partial<SystemConfig>) => void | Promise<void>;
  toggleRole: (role: string, on: boolean) => void;
}>();
const emit = defineEmits<{ "update:config": [SystemConfig] }>();
function setField<K extends keyof SystemConfig>(key: K, value: SystemConfig[K]) {
  emit("update:config", { ...props.config, [key]: value });
}
const { t } = useTranslation();
</script>

<template>
  <!-- 系统配置 -->
  <div class="card">
    <h2 class="card-title">
      <el-icon
        :size="14"
        class="title-ico"
      >
        <Setting />
      </el-icon>
      {{ t("page.admin.systemConfig") }}
    </h2>
    <div class="cfg">
      <label class="cfg-label">{{ t("page.admin.defaultChatModel") }}</label>
      <el-input
        :model-value="config.defaultModel"
        :aria-label="t('page.admin.defaultChatModel')"
        size="small"
        @update:model-value="(v: string) => setField('defaultModel', v)"
      />
      <label class="cfg-label">{{ t("page.admin.embeddingModel") }}</label>
      <el-input
        :model-value="config.embeddingModel"
        :aria-label="t('page.admin.embeddingModel')"
        size="small"
        @update:model-value="(v: string) => setField('embeddingModel', v)"
      />
      <div class="cfg-grid">
        <div>
          <label class="cfg-label">{{ t("page.admin.rateLimitReqMin") }}<span class="cfg-hint">{{ t("page.admin.envVar") }}</span></label>
          <el-input
            :model-value="config.rateLimitPerMin"
            :aria-label="t('page.admin.rateLimitReqMin')"
            size="small"
            readonly
            class="readonly"
          />
        </div>
        <div>
          <label class="cfg-label">{{ t("page.admin.uploadLimitMb") }}</label>
          <el-input
            :model-value="config.maxUploadMb"
            :aria-label="t('page.admin.uploadLimitMb')"
            type="number"
            size="small"
            @update:model-value="(v: string | number) => setField('maxUploadMb', Number(v))"
          />
        </div>
      </div>
      <div class="divider" />
      <div class="switch-row">
        <div>
          <p class="switch-title">
            {{ t("page.admin.allowSignup") }}
          </p>
          <p class="switch-sub">
            {{ t("page.admin.newUsersCannotRegisterWhenOff") }}
          </p>
        </div>
        <el-switch
          :model-value="config.allowSignup"
          :aria-label="t('page.admin.allowSignup')"
          @change="(v: string | number | boolean) => patchConfig({ allowSignup: Boolean(v) })"
        />
      </div>
      <div class="switch-row">
        <div>
          <p class="switch-title">
            {{ t("page.admin.maintenanceMode") }}
          </p>
          <p class="switch-sub">
            {{ t("page.admin.usersSeeTheMaintenancePageWhen") }}
          </p>
        </div>
        <el-switch
          :model-value="config.maintenanceMode"
          :aria-label="t('page.admin.maintenanceMode')"
          @change="(v: string | number | boolean) => patchConfig({ maintenanceMode: Boolean(v) })"
        />
      </div>
      <div class="divider" />
      <div>
        <p class="switch-title">
          {{ t("page.admin.n2faEnforcementPolicy") }}
        </p>
        <p class="switch-sub">
          {{ t("page.admin.usersWithTheSelectedRolesMust") }}
        </p>
        <div class="role-grid">
          <label
            v-for="r in roleOptions"
            :key="r.role"
            class="role-row"
          >
            <span class="role-name">{{ r.label }}</span>
            <el-switch
              :model-value="config.required2FARoles.includes(r.role)"
              size="small"
              :aria-label="`${r.label} · ${t('page.admin.n2faEnforcementPolicy')}`"
              @change="(v: string | number | boolean) => toggleRole(r.role, Boolean(v))"
            />
          </label>
        </div>
      </div>
      <el-button
        size="small"
        class="save-btn"
        :loading="savingCfg"
        @click="patchConfig(config)"
      >
        {{ t("page.admin.saveConfig") }}
      </el-button>
    </div>
  </div>
</template>
