<script setup lang="ts">
import { ref } from "vue";
import { useTranslation } from "i18next-vue";
import { ApiError, errorMessage } from "@/api/client";
import { deleteKb, patchKb, type Kb } from "@/api/kb";

const { t } = useTranslation();
const props = defineProps<{ kbId: string; kb: Kb | null }>();
const emit = defineEmits<{ saved: []; deleted: [] }>();

const open = ref(false);
const editName = ref("");
const editDesc = ref("");
const editGraphRag = ref(false);
const settingsMsg = ref<string | null>(null);

function show() {
  editName.value = props.kb?.name ?? "";
  editDesc.value = props.kb?.desc ?? "";
  editGraphRag.value = props.kb?.settings?.graphRag === true;
  settingsMsg.value = null;
  open.value = true;
}

async function save() {
  if (!editName.value.trim()) return;
  try {
    await patchKb(props.kbId, { name: editName.value.trim(), desc: editDesc.value.trim(), graphRag: editGraphRag.value });
    open.value = false;
    emit("saved");
  } catch (e) {
    settingsMsg.value = e instanceof ApiError && e.message ? e.message : t("page.settings.saveFailed");
  }
}

async function remove() {
  if (!window.confirm(t("page.kb.deleteAllDocumentsAndVectorIndexes", { name: props.kb?.name ?? "" }))) return;
  settingsMsg.value = null;
  try {
    await deleteKb(props.kbId);
    open.value = false;
    emit("deleted");
  } catch (e) {
    // 删除失败保留弹窗并提示（不再静默）
    settingsMsg.value = errorMessage(e, t("common.requestFailed"));
  }
}

defineExpose({ show });
</script>

<template>
  <el-dialog
    v-model="open"
    :title="t('page.kb-settings-dialog.kbSettings')"
    width="420px"
  >
    <div class="form">
      <label class="field">
        <span class="label">{{ t("page.new-kb-dialog.name") }}</span>
        <el-input v-model="editName" />
      </label>
      <label class="field">
        <span class="label">{{ t("page.kb-settings-dialog.description") }}</span>
        <el-input
          v-model="editDesc"
          type="textarea"
          :rows="2"
        />
      </label>
      <label class="field graph-rag-field">
        <el-checkbox v-model="editGraphRag">
          {{ t("page.kb-settings-dialog.graphRagLabel") }}
        </el-checkbox>
        <span class="hint">{{ t("page.kb-settings-dialog.graphRagHint") }}</span>
      </label>
      <p
        v-if="settingsMsg"
        class="err"
      >
        {{ settingsMsg }}
      </p>
    </div>
    <template #footer>
      <div class="dialog-footer-bar">
        <el-button
          type="danger"
          plain
          class="dialog-danger-left"
          @click="remove"
        >
          {{ t("page.kb.deleteKnowledgeBase") }}
        </el-button>
        <el-button @click="open = false">
          {{ t("common.cancel") }}
        </el-button>
        <el-button
          type="primary"
          @click="save"
        >
          {{ t("common.save") }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped src="../../views/kb-detail.css"></style>
<style scoped>
.graph-rag-field { display: grid; gap: 4px; }
.graph-rag-field .hint { font-size: 12px; color: hsl(var(--muted-foreground, 220 9% 46%)); }
</style>
