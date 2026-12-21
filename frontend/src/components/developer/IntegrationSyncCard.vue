<script setup lang="ts">
// 文档同步卡片（Notion / Confluence；P1-5：从 IntegrationsPanel.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { RefreshRight, Download, Loading } from "@element-plus/icons-vue";

export interface SyncResult {
  source: "notion" | "confluence";
  imported: number;
  skipped: number;
  failed: number;
  error?: string;
}

defineProps<{
  kbs: { id: string; name: string }[];
  syncing: "notion" | "confluence" | null;
  syncResult: SyncResult | null;
}>();
const syncKb = defineModel<string>("syncKb", { required: true });
const notionDb = defineModel<string>("notionDb", { required: true });
const confSpace = defineModel<string>("confSpace", { required: true });
const emit = defineEmits<{ sync: [source: "notion" | "confluence"] }>();
const { t } = useTranslation();
</script>

<template>
  <!-- Notion / Confluence 同步 -->
  <div class="card">
    <h3 class="card-title">
      <el-icon
        :size="14"
        class="title-ico"
      >
        <RefreshRight />
      </el-icon>
      {{ t("page.developer.s81") }}
    </h3>
    <p class="card-desc">
      {{ t("page.developer.s82") }}
    </p>
    <div class="body">
      <div class="grid2">
        <div>
          <label class="lbl">{{ t("page.developer.s47") }}</label>
          <el-select
            v-model="syncKb"
            :placeholder="t('page.developer.s48')"
          >
            <el-option
              v-for="kb in kbs"
              :key="kb.id"
              :value="kb.id"
              :label="kb.name"
            />
          </el-select>
        </div>
        <div>
          <label class="lbl">Notion</label>
          <el-input
            v-model="notionDb"
            :placeholder="t('page.developer.s84')"
          />
        </div>
      </div>
      <div class="grid2 sync-row">
        <div>
          <label class="lbl">Confluence</label>
          <el-input
            v-model="confSpace"
            :placeholder="t('page.developer.s85')"
          />
        </div>
        <div class="sync-btns">
          <el-button
            size="small"
            class="grow"
            :disabled="syncing !== null"
            @click="emit('sync', 'notion')"
          >
            <el-icon
              v-if="syncing === 'notion'"
              class="is-loading"
            >
              <Loading />
            </el-icon>
            <el-icon
              v-else
            >
              <Download />
            </el-icon>
            {{ t("page.developer.s83") }} Notion
          </el-button>
          <el-button
            size="small"
            class="grow"
            :disabled="syncing !== null"
            @click="emit('sync', 'confluence')"
          >
            <el-icon
              v-if="syncing === 'confluence'"
              class="is-loading"
            >
              <Loading />
            </el-icon>
            <el-icon
              v-else
            >
              <Download />
            </el-icon>
            {{ t("page.developer.s83") }} Confluence
          </el-button>
        </div>
      </div>
      <p
        v-if="syncResult"
        class="sync-result"
      >
        <span
          v-if="syncResult.error"
          class="err-text"
        >{{ syncResult.error }}</span>
        <span
          v-else
          class="hint"
        >
          {{ syncResult.source === "notion" ? "Notion" : "Confluence" }} {{ t("page.developer.s89") }}：
          {{ t("page.developer.s90") }} {{ syncResult.imported }} / {{ t("page.developer.s91") }} {{ syncResult.skipped }} / {{ t("page.developer.s92") }} {{ syncResult.failed }}
        </span>
      </p>
      <p class="hint">
        {{ t("page.developer.s93") }}
      </p>
    </div>
  </div>
</template>
