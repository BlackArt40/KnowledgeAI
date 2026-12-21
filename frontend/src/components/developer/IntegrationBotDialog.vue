<script setup lang="ts">
// 新建机器人对话框（P1-5：从 IntegrationsPanel.vue 拆出的子组件；scoped 样式随 teleport 生效）。
import { useTranslation } from "i18next-vue";
import type { CreateBotInput } from "@kai/shared/contracts/integrations";

defineProps<{
  open: boolean;
  name: string;
  platform: CreateBotInput["platform"];
  kb: string;
  kbs: { id: string; name: string }[];
  error: string;
}>();
const emit = defineEmits<{
  "update:open": [boolean];
  "update:name": [string];
  "update:platform": [CreateBotInput["platform"]];
  "update:kb": [string];
  submit: [];
}>();

const PLATFORMS = ["slack", "feishu", "dingtalk", "test"] as const;
const { t } = useTranslation();
</script>

<template>
  <!-- 新建机器人对话框 -->
  <el-dialog
    :model-value="open"
    :title="t('page.developer.newBot')"
    width="420px"
    @update:model-value="emit('update:open', $event)"
  >
    <p class="dialog-desc">
      {{ t("page.developer.bindAKnowledgeBaseAndA") }}
    </p>
    <div class="dialog-form">
      <label class="lbl">{{ t("page.developer.name") }}</label>
      <el-input
        :model-value="name"
        :placeholder="t('page.developer.financeQAndABot')"
        @update:model-value="emit('update:name', $event)"
      />
      <label class="lbl">{{ t("page.developer.platform") }}</label>
      <el-select
        :model-value="platform"
        @update:model-value="emit('update:platform', $event)"
      >
        <el-option
          v-for="p in PLATFORMS"
          :key="p"
          :value="p"
          :label="p"
        />
      </el-select>
      <label class="lbl">{{ t("page.developer.knowledgeBase") }}</label>
      <el-select
        :model-value="kb"
        :placeholder="t('page.developer.selectAKnowledgeBase')"
        @update:model-value="emit('update:kb', $event)"
      >
        <el-option
          v-for="opt in kbs"
          :key="opt.id"
          :value="opt.id"
          :label="opt.name"
        />
      </el-select>
      <p
        v-if="error"
        class="err-text"
      >
        {{ error }}
      </p>
    </div>
    <template #footer>
      <el-button @click="emit('update:open', false)">
        {{ t("page.developer.cancel") }}
      </el-button>
      <el-button
        type="primary"
        @click="emit('submit')"
      >
        {{ t("page.developer.create") }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.lbl {
  display: block;
  margin-bottom: 4px;
  font-size: 13px;
  font-weight: 500;
}
.dialog-desc {
  margin: 0 0 12px;
  font-size: 13px;
  color: hsl(var(--muted-foreground));
}
.dialog-form {
  display: grid;
  gap: 10px;
}
.err-text {
  color: hsl(var(--destructive));
}
</style>
