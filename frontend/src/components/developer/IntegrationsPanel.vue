<script setup lang="ts">
// 集成市场（V5）：
// Embeddable Widget 片段生成（apiKey/kbId → 可复制 script）+ 群机器人管理
// （创建一次性 token/启停/删除）+ Chrome 扩展 + n8n/Zapier 文档 + Notion/
// Confluence 文档同步（同步结果计数）。文案全走 page.developer.embeddableWidget+。
import { computed, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import { CopyDocument, Check, Compass, Setting, RefreshRight } from "@element-plus/icons-vue";
import { fetchKbs } from "@/api/kb";
import { errorMessage } from "@/api/client";
import {
  fetchBots, createBot, patchBot, deleteBot, runSync,
  type BotBinding,
} from "@/api/developer";
import type { CreateBotInput } from "@kai/shared/contracts/integrations";
import IntegrationBotsCard from "./IntegrationBotsCard.vue";
import IntegrationSyncCard from "./IntegrationSyncCard.vue";
import IntegrationBotDialog from "./IntegrationBotDialog.vue";

const { t } = useTranslation();

const bots = ref<BotBinding[]>([]);
const kbs = ref<{ id: string; name: string }[]>([]);
const loading = ref(true);
const copied = ref("");

const widgetKey = ref("");
const widgetKb = ref("");

const createOpen = ref(false);
const botName = ref("");
const botPlatform = ref<CreateBotInput["platform"]>("slack");
const botKb = ref("");
const botToken = ref<{ token: string; id: string } | null>(null);
const error = ref("");
/** 页面级写操作失败提示（P1-4：启停/删除机器人、加载失败不再静默） */
const actionError = ref("");

const syncKb = ref("");
const notionDb = ref("");
const confSpace = ref("");
const syncing = ref<"notion" | "confluence" | null>(null);
const syncResult = ref<{
  source: "notion" | "confluence";
  imported: number;
  skipped: number;
  failed: number;
  error?: string;
} | null>(null);

async function load() {
  loading.value = true;
  try {
    const [b, k] = await Promise.all([
      fetchBots(),
      fetchKbs().then((list) => list.map((x) => ({ id: x.id, name: x.name }))).catch(() => []),
    ]);
    bots.value = b;
    kbs.value = k;
  } catch (e) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
  loading.value = false;
}

onMounted(() => void load());

function copy(text: string, tag: string) {
  void navigator.clipboard?.writeText(text);
  copied.value = tag;
  setTimeout(() => (copied.value = ""), 1500);
}

async function submitCreateBot() {
  error.value = "";
  if (!botKb.value) {
    error.value = t("page.developer.pickAKnowledgeBase");
    return;
  }
  try {
    const d = await createBot({ name: botName.value, platform: botPlatform.value, kbId: botKb.value });
    botToken.value = { token: d.bot.token, id: d.bot.id };
    createOpen.value = false;
    botName.value = "";
    botKb.value = "";
    void load();
  } catch (e) {
    error.value = e instanceof Error && e.message && !e.message.startsWith("API ") ? e.message : t("page.developer.requestFailedPleaseRetry");
  }
}

async function toggleBot(bot: BotBinding) {
  actionError.value = "";
  try {
    await patchBot(bot.id, { active: !bot.active });
  } catch (e) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
  void load();
}

async function removeBot(id: string) {
  actionError.value = "";
  try {
    await deleteBot(id);
  } catch (e) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  }
  void load();
}

async function doSync(source: "notion" | "confluence") {
  if (!syncKb.value) {
    syncResult.value = { source, imported: 0, skipped: 0, failed: 0, error: t("page.developer.pickAKnowledgeBase") };
    return;
  }
  if (source === "notion" && !notionDb.value.trim()) {
    syncResult.value = { source, imported: 0, skipped: 0, failed: 0, error: t("page.developer.pleaseEnterANotionDatabaseId") };
    return;
  }
  if (source === "confluence" && !confSpace.value.trim()) {
    syncResult.value = { source, imported: 0, skipped: 0, failed: 0, error: t("page.developer.pleaseEnterAConfluenceSpaceKey") };
    return;
  }
  syncing.value = source;
  syncResult.value = null;
  try {
    const d = await runSync(
      source,
      source === "notion"
        ? { kbId: syncKb.value, databaseId: notionDb.value.trim() }
        : { kbId: syncKb.value, spaceKey: confSpace.value.trim() }
    );
    syncResult.value = { source, imported: d.imported ?? 0, skipped: d.skipped ?? 0, failed: d.failed ?? 0 };
  } catch {
    syncResult.value = { source, imported: 0, skipped: 0, failed: 0, error: t("page.developer.syncFailedCheckYourConnectionConfig") };
  } finally {
    syncing.value = null;
  }
}

const origin = typeof window !== "undefined" ? window.location.origin : "";
// 注意：字符串里的闭合 script 标签必须写成 <\/script>（含注释内）——SFC 的
// script 块按裸文本解析，字面的闭合序列会提前终止块，导致模板丢失 setup 绑定。
const widgetSnippet = computed(
  () => `<!-- ${t("page.developer.copyToAnyWebsite")} -->
<script src="${origin}/widget/kai-widget.js"><\/script>
<script>
  KnowledgeAIWidget.init({
    endpoint: "${origin}",
    apiKey: "${widgetKey.value}",
    kbId: "${widgetKb.value}",
    title: "${t("page.developer.aiAssistant")}",
  });
<\/script>`
);
</script>

<template>
  <div class="integrations">
    <p
      v-if="actionError"
      class="action-error"
      role="alert"
    >
      {{ actionError }}
    </p>
    <!-- Embeddable Widget -->
    <div class="card">
      <h3 class="card-title">
        <el-icon
          :size="14"
          class="title-ico"
        >
          <Compass />
        </el-icon>
        {{ t("page.developer.embeddableWidget") }}
      </h3>
      <p class="card-desc">
        {{ t("page.developer.aSingleFileZeroDependencyQ") }}
      </p>
      <div class="body">
        <div class="grid2">
          <div>
            <label class="lbl">{{ t("page.developer.apiKeyChatRead") }}</label>
            <el-input
              v-model="widgetKey"
              placeholder="kai_sk_...（chat:read）"
            />
          </div>
          <div>
            <label class="lbl">{{ t("page.developer.knowledgeBase") }}</label>
            <el-select
              v-model="widgetKb"
              :placeholder="t('page.developer.selectAKnowledgeBase')"
            >
              <el-option
                v-for="kb in kbs"
                :key="kb.id"
                :value="kb.id"
                :label="kb.name"
              />
            </el-select>
          </div>
        </div>
        <div class="snippet">
          <pre class="code">{{ widgetSnippet }}</pre>
          <el-button
            size="small"
            class="snippet-copy"
            @click="copy(widgetSnippet, 'widget')"
          >
            <el-icon
              v-if="copied === 'widget'"
              class="ok-text"
            >
              <Check />
            </el-icon>
            <el-icon
              v-else
            >
              <CopyDocument />
            </el-icon>
            {{ copied === "widget" ? t("page.developer.copied") : t("page.developer.copy") }}
          </el-button>
        </div>
        <p class="hint">
          {{ t("page.developer.noteTheWidgetKeyIsVisible") }}
        </p>
      </div>
    </div>

    <IntegrationBotsCard
      :bots="bots"
      :loading="loading"
      :bot-token="botToken"
      :copied="copied"
      :origin="origin"
      @create="createOpen = true"
      @toggle="toggleBot"
      @remove="removeBot"
      @copy="copy"
    />

    <!-- Chrome 扩展 -->
    <div class="card">
      <h3 class="card-title">
        <el-icon
          :size="14"
          class="title-ico"
        >
          <Setting />
        </el-icon>
        {{ t("page.developer.chromeExtension") }}
      </h3>
      <p class="card-desc">
        {{ t("page.developer.selectTextOnAnyPageRight") }}
      </p>
      <p class="hint">
        {{ t("page.developer.sourceLivesInIntegrationsChromeExtension") }}
      </p>
    </div>

    <!-- n8n / Zapier -->
    <div class="card">
      <h3 class="card-title">
        <el-icon
          :size="14"
          class="title-ico"
        >
          <RefreshRight />
        </el-icon>
        {{ t("page.developer.n8nZapierWorkflows") }}
      </h3>
      <p class="card-desc">
        {{ t("page.developer.connect500WorkflowToolsViaThe") }}
      </p>
      <div class="body">
        <div class="snippet">
          <p class="snippet-label">
            {{ t("page.developer.n8nHttpRequestNode") }}
          </p>
          <pre class="code">{{ t("page.developer.postApiChatHeadersBodyReturns") }}</pre>
        </div>
        <p class="hint">
          {{ t("page.developer.webhookTriggerCreateASubscriptionOn") }}
        </p>
      </div>
    </div>

    <IntegrationSyncCard
      v-model:sync-kb="syncKb"
      v-model:notion-db="notionDb"
      v-model:conf-space="confSpace"
      :kbs="kbs"
      :syncing="syncing"
      :sync-result="syncResult"
      @sync="doSync"
    />

    <IntegrationBotDialog
      v-model:open="createOpen"
      v-model:name="botName"
      v-model:platform="botPlatform"
      v-model:kb="botKb"
      :kbs="kbs"
      :error="error"
      @submit="submitCreateBot"
    />
  </div>
</template>

<style src="../../styles/integrations.css"></style>
