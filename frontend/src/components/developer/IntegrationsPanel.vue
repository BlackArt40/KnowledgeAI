<script setup lang="ts">
// 集成面板（主线只保留一个 30 秒可演示的集成：Embeddable Widget）。
// 群机器人 / Chrome·VS Code 扩展 / Notion·Confluence 同步已移至 appendix 分支。
import { computed, onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import { CopyDocument, Check, Compass } from "@element-plus/icons-vue";
import { fetchKbs } from "@/api/kb";

const { t } = useTranslation();
const kbs = ref<{ id: string; name: string }[]>([]);
const copied = ref("");
const widgetKey = ref("");
const widgetKb = ref("");

onMounted(() => {
  void fetchKbs()
    .then((list) => { kbs.value = list.map((x) => ({ id: x.id, name: x.name })); })
    .catch(() => { kbs.value = []; });
});

function copy(text: string, tag: string) {
  void navigator.clipboard?.writeText(text);
  copied.value = tag;
  setTimeout(() => (copied.value = ""), 1500);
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
          <pre
            class="code"
            tabindex="0"
          >{{ widgetSnippet }}</pre>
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
            <el-icon v-else>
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
  </div>
</template>

<style src="../../styles/integrations.css"></style>
