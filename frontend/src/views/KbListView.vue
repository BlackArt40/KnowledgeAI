<script setup lang="ts">
// 知识库列表（V3）：
// 卡片网格（统计/共享标识/owner）、新建对话框（name/desc/color/initial）、
// 删除（owner）、?new=1 深链接自动开新建。
import { onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useTranslation } from "i18next-vue";
import { ArrowRight, Plus } from "@element-plus/icons-vue";
import { createKb, deleteKb, fetchKbs, type KbListItem } from "@/api/kb";
import { ApiError, errorMessage } from "@/api/client";
import { kbAvatarBackground } from "@/lib/ui/kb-color";
import { KB_COLORS } from "@/lib/ui/palette";
import { formatRelative } from "@kai/shared/format";

const { t } = useTranslation();
const route = useRoute();
const router = useRouter();

const kbs = ref<KbListItem[]>([]);
const loading = ref(true);
const createOpen = ref(false);
const creating = ref(false);
const createError = ref<string | null>(null);
/** 列表级写操作失败（删除知识库）：不再吞错，展示原因供重试 */
const actionError = ref<string | null>(null);
const form = ref({ name: "", desc: "", color: KB_COLORS[0] as string, initial: "" });

const COLORS = KB_COLORS;

async function refresh() {
  try {
    kbs.value = await fetchKbs();
  } catch {
    /* ignore */
  }
  loading.value = false;
}

onMounted(() => {
  void refresh();
  // 深链接 ?new=1：打开新建对话框并清参（防刷新重复触发）
  if (route.query.new === "1") {
    createOpen.value = true;
    void router.replace({ path: "/knowledge-base" });
  }
});

async function submitCreate() {
  if (!form.value.name.trim()) return;
  creating.value = true;
  createError.value = null;
  try {
    const kb = await createKb({
      name: form.value.name.trim(),
      desc: form.value.desc.trim() || undefined,
      color: form.value.color,
      initial: form.value.initial.trim() || form.value.name.trim().charAt(0).toUpperCase(),
    });
    createOpen.value = false;
    form.value = { name: "", desc: "", color: COLORS[0], initial: "" };
    await router.push(`/knowledge-base/${kb.id}`);
  } catch (e) {
    createError.value = e instanceof ApiError && e.message ? e.message : t("page.settings.networkErrorPleaseRetry");
  } finally {
    creating.value = false;
  }
}

async function remove(kb: KbListItem) {
  if (!window.confirm(t("page.kb.deleteAllDocumentsAndVectorIndexes", { name: kb.name }) )) return;
  actionError.value = null;
  try {
    await deleteKb(kb.id);
    await refresh();
  } catch (e) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
}
</script>

<template>
  <div class="wrap">
    <div class="head">
      <div>
        <h2>{{ t("page.kb.title") }}</h2>
        <p class="sub">
          {{ t("page.kb.subtitle", { count: kbs.length }) }}
        </p>
      </div>
      <el-button
        type="primary"
        :icon="Plus"
        @click="createOpen = true"
      >
        {{ t("page.kb.newKb") }}
      </el-button>
    </div>

    <p
      v-if="actionError"
      class="err action-err"
      role="alert"
    >
      {{ actionError }}
    </p>

    <div
      v-if="loading"
      class="sk"
      style="height: 200px"
    />
    <div
      v-else-if="kbs.length === 0"
      class="empty"
    >
      <p>{{ t("page.new-kb-dialog.createAKnowledgeBaseThenUpload") }}</p>
      <el-button
        type="primary"
        plain
        @click="createOpen = true"
      >
        {{ t("page.kb.newKb") }}
      </el-button>
    </div>

    <div
      v-else
      class="grid"
    >
      <div
        v-for="kb in kbs"
        :key="kb.id"
        class="kb-card"
      >
        <router-link
          :to="`/knowledge-base/${kb.id}`"
          class="kb-main"
        >
          <div class="kb-head">
            <span
              class="kb-avatar"
              :style="{ background: kbAvatarBackground(kb.color, kb.name) }"
            >
              {{ kb.initial || kb.name.charAt(0) }}
            </span>
            <span class="kb-name">{{ kb.name }}</span>
            <span
              v-if="kb.shared"
              class="badge shared"
            >{{ t("page.kb.sharedBy", { owner: kb.ownerName }) }}</span>
          </div>
          <p class="kb-desc">
            {{ kb.desc || t("page.kb.noDesc") }}
          </p>
          <div class="kb-stats">
            <span class="stat">{{ t("page.kb.docs", { count: kb.stats.total }) }}</span>
            <span class="stat">{{ t("page.document-list.chunks", { count: kb.stats.chunks }) }}</span>
            <span
              v-if="kb.stats.processing > 0"
              class="stat processing"
            >
              {{ kb.stats.processing }} {{ t("page.kb.processing") }}
            </span>
          </div>
          <div class="kb-foot">
            <span class="owner">{{ kb.ownerName }}</span>
            <span class="time">{{ formatRelative(kb.updatedAt as number) }}</span>
          </div>
        </router-link>
        <div class="kb-actions">
          <div class="kb-actions-left">
            <router-link
              :to="`/knowledge-base/${kb.id}`"
              class="kb-enter-btn"
            >
              {{ t("page.kb.enterKb") }}
              <el-icon :size="13"><ArrowRight /></el-icon>
            </router-link>
            <router-link
              v-if="kb.settings?.graphRag === true"
              :to="`/knowledge-base/${kb.id}/graph`"
              class="btn outline small graph-link"
            >
              {{ t("page.knowledge-graph.knowledgeGraph") }}
            </router-link>
          </div>
          <el-button
            v-if="!kb.shared"
            size="small"
            type="danger"
            plain
            @click="remove(kb)"
          >
            {{ t("page.kb.deleteKb") }}
          </el-button>
        </div>
      </div>
    </div>

    <el-dialog
      v-model="createOpen"
      :title="t('page.new-kb-dialog.newKnowledgeBase')"
      width="440px"
      @closed="createError = null"
    >
      <div class="form">
        <label class="field">
          <span class="label">{{ t("page.new-kb-dialog.name") }}</span>
          <el-input
            v-model="form.name"
            :placeholder="t('page.new-kb-dialog.exampleProductDocs')"
            required
          />
        </label>
        <label class="field">
          <span class="label">{{ t("page.new-kb-dialog.descriptionOptional") }}</span>
          <el-input
            v-model="form.desc"
            type="textarea"
            :rows="2"
            :placeholder="t('page.new-kb-dialog.oneLineDescribingThisKbsPurpose')"
          />
        </label>
        <div class="field">
          <span class="label">{{ t("page.new-kb-dialog.themeColor") }}</span>
          <div class="colors">
            <button
              v-for="c in COLORS"
              :key="c"
              type="button"
              class="color-dot"
              :style="{ background: c }"
              :class="{ active: form.color === c }"
              @click="form.color = c"
            />
          </div>
        </div>
        <p
          v-if="createError"
          class="err"
        >
          {{ createError }}
        </p>
      </div>
      <template #footer>
        <el-button @click="createOpen = false">
          {{ t("common.cancel") }}
        </el-button>
        <el-button
          type="primary"
          :loading="creating"
          @click="submitCreate"
        >
          {{ t("common.create") }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/kb-list-view.css"></style>
