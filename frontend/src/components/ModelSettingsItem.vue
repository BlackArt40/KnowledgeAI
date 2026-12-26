<script setup lang="ts">
// 单条模型配置卡片（ModelSettings 列表项）：徽章（默认/停用/连接状态）、启停、
// 测试连接、设为默认、编辑与删除确认，以及本次测试的内联结果提示。
import { useTranslation } from "i18next-vue";
import type { ModelConfigSafe } from "@/api/models";

defineProps<{
  m: ModelConfigSafe;
  busy: boolean;
  testing: boolean;
  feedback?: { ok: boolean; text: string };
  testedAtText: string;
}>();

const emit = defineEmits<{
  toggle: [value: string | number | boolean];
  test: [];
  default: [];
  edit: [];
  remove: [];
}>();

const { t } = useTranslation();
</script>

<template>
  <div
    class="ms-item"
    :data-model-id="m.id"
  >
    <div class="ms-item-top">
      <div class="ms-badges">
        <span class="ms-name">{{ m.name }}</span>
        <span class="ms-badge">{{ m.providerName }}</span>
        <span
          v-if="m.isDefault"
          class="ms-badge ok"
        >{{ t("page.model-settings.default") }}</span>
        <span
          v-if="!m.enabled"
          class="ms-badge muted"
        >{{ t("page.model-settings.disabled") }}</span>
        <span
          v-if="m.lastTestOk !== null"
          class="ms-badge"
          :class="m.lastTestOk ? 'ok' : 'err'"
        >
          {{ m.lastTestOk ? t("page.model-settings.connectionOk") : t("page.model-settings.connectionFailed") }}
        </span>
        <span
          v-if="testedAtText"
          class="ms-time"
        >{{ testedAtText }}</span>
      </div>
      <div class="ms-actions">
        <span class="ms-switch">
          <span class="ms-switch-label">{{ t("page.model-settings.enableSwitchLabel") }}</span>
          <el-switch
            :model-value="m.enabled"
            :disabled="busy"
            :aria-label="t('page.model-settings.enableSwitchLabel')"
            @update:model-value="emit('toggle', $event)"
          />
        </span>
        <el-button
          size="small"
          :loading="testing"
          @click="emit('test')"
        >
          {{ t("page.model-settings.testConnection") }}
        </el-button>
        <el-button
          v-if="!m.isDefault"
          size="small"
          @click="emit('default')"
        >
          {{ m.isDefault ? t("page.model-settings.default") : t("page.model-settings.setAsDefault") }}
        </el-button>
        <el-button
          size="small"
          @click="emit('edit')"
        >
          {{ t("common.edit") }}
        </el-button>
        <el-popconfirm
          :title="t('page.model-settings.confirmDeleteModel')"
          :confirm-button-text="t('common.delete')"
          :cancel-button-text="t('common.cancel')"
          width="240"
          @confirm="emit('remove')"
        >
          <template #reference>
            <el-button
              size="small"
              type="danger"
              plain
            >
              {{ t("common.delete") }}
            </el-button>
          </template>
        </el-popconfirm>
      </div>
    </div>
    <div class="ms-meta">
      <span>{{ t("page.model-settings.chatModel") }}: <code>{{ m.chatModel }}</code></span>
      <span>Base URL: <code class="mono">{{ m.baseUrl }}</code></span>
      <code
        v-if="m.hasKey"
        class="mono key-mask"
      >{{ m.apiKeyMasked }}</code>
      <span
        v-else
        class="ms-badge muted"
      >{{ t("page.model-settings.noKey") }}</span>
    </div>
    <p
      v-if="feedback"
      class="ms-feedback"
      :class="feedback.ok ? 'ok' : 'err'"
      role="status"
    >
      {{ feedback.text }}
    </p>
  </div>
</template>

<style scoped src="./model-settings-item.css"></style>
