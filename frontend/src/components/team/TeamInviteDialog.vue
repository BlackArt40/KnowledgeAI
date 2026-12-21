<script setup lang="ts">
// 团队邀请对话框（P1-5：从 TeamView.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";

defineProps<{
  open: boolean;
  email: string;
  role: string;
  busy: boolean;
  error: string | null;
  link: string;
  assignableRoles: string[];
  roleBadge: Record<string, string>;
}>();
const emit = defineEmits<{
  "update:open": [boolean];
  "update:email": [string];
  "update:role": [string];
  submit: [];
  "clear-error": [];
}>();

const { t } = useTranslation();
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="t('page.invite-dialog.inviteMember')"
    width="400px"
    @update:model-value="emit('update:open', $event)"
    @closed="emit('clear-error')"
  >
    <div class="form">
      <label class="field">
        <span class="label">{{ t("page.invite-dialog.email") }}</span>
        <el-input
          :model-value="email"
          type="email"
          placeholder="member@company.com"
          required
          @update:model-value="emit('update:email', $event)"
        />
      </label>
      <label class="field">
        <span class="label">{{ t("page.invite-dialog.role") }}</span>
        <el-select
          :model-value="role"
          style="width: 100%"
          @update:model-value="emit('update:role', $event)"
        >
          <el-option
            v-for="r in assignableRoles"
            :key="r"
            :value="r"
            :label="roleBadge[r]"
          />
        </el-select>
      </label>
      <p
        v-if="error"
        class="err"
      >
        {{ error }}
      </p>
      <label
        v-if="link"
        class="field"
      >
        <span class="label">{{ t("page.team.inviteLinkHint") }}</span>
        <el-input
          :model-value="link"
          readonly
          size="small"
        />
      </label>
    </div>
    <template #footer>
      <el-button @click="emit('update:open', false)">
        {{ t("common.cancel") }}
      </el-button>
      <el-button
        type="primary"
        :loading="busy"
        @click="emit('submit')"
      >
        {{ t("page.invite-dialog.inviteMember") }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.form { display: grid; gap: 14px; }
.field { display: grid; gap: 6px; }
.label { font-size: 13px; font-weight: 500; }
.err { margin: 0; font-size: 13px; color: hsl(var(--destructive)); }
</style>
