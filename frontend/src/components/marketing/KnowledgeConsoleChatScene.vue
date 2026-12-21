<script setup lang="ts">
// 演示台问答场景（P1-5：从 KnowledgeConsole.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { Collection, MagicStick, Loading, Search, Promotion, Document } from "@element-plus/icons-vue";
import type { ChatPhase } from "./useKnowledgeConsole";

defineProps<{
  chatPhase: ChatPhase;
  chatInput: string;
  typedAnswer: string;
  chatDone: boolean;
  chatSources: { title: string; page: string }[];
  chatQuestion: string;
}>();
const { t } = useTranslation();
</script>

<template>
  <div class="chat-scene">
    <div class="chat-main">
      <div class="kb-select-row">
        <span class="ghost-chip">
          <el-icon
            :size="11"
            class="title-ico"
          ><Collection /></el-icon>
          {{ t("page.hero.productKb") }}
        </span>
        <span class="badge ok">{{ t("page.chat.docsSearchable", { count: 3 }) }}</span>
      </div>

      <div class="chat-msgs">
        <div
          v-if="chatPhase === 'idle' || chatPhase === 'typing'"
          class="chat-empty"
        >
          <span class="empty-ava">
            <el-icon :size="15"><MagicStick /></el-icon>
          </span>
          <div class="chat-empty-title">
            {{ t("page.chat.qAndAWithYourKnowledge") }}
          </div>
          <div class="chat-empty-sub">
            {{ t("page.chat.askAQuestionAiRetrievesRelevant") }}
          </div>
        </div>
        <div
          v-else
          class="chat-thread"
        >
          <div class="q-row">
            <div class="q-bubble">
              {{ chatQuestion }}
            </div>
          </div>
          <div class="a-row">
            <span class="a-ava">
              <el-icon :size="12"><MagicStick /></el-icon>
            </span>
            <div class="a-bubble">
              <span v-if="chatPhase === 'sent' || chatPhase === 'retrieving'">
                <el-icon
                  :size="11"
                  class="is-loading"
                ><Loading /></el-icon>
                {{ t("page.hero.searchingTheKnowledgeBase") }}
              </span>
              <span v-else>
                {{ typedAnswer }}<span
                  v-if="chatPhase === 'streaming'"
                  class="caret"
                /><span
                  v-if="chatDone"
                  class="cites"
                >
                  <span class="cite-n">1</span>
                  <span class="cite-n">2</span>
                </span>
              </span>
            </div>
          </div>
        </div>
      </div>

      <div class="chat-input-area">
        <span class="ws-pill">
          <el-icon :size="10"><Search /></el-icon>
          {{ t("page.chat.webSearch") }}
        </span>
        <div class="chat-input">
          <span class="chat-input-text">
            <template v-if="chatPhase === 'typing'">
              {{ chatInput }}<span class="caret" />
            </template>
            <template v-else-if="chatPhase === 'idle'">
              <span class="dim">{{ t("page.chat.askTheKnowledgeBase", { extra: "" }) }}</span>
            </template>
            <template v-else>
              {{ chatInput || t("page.chat.askTheKnowledgeBase", { extra: "" }) }}
            </template>
          </span>
          <span class="send-dot">
            <el-icon :size="10"><Promotion /></el-icon>
          </span>
        </div>
      </div>
    </div>

    <!-- 引用来源面板（同真实问答页右侧栏） -->
    <div class="chat-sources">
      <div class="src-head">
        <el-icon
          :size="11"
          class="title-ico"
        >
          <Document />
        </el-icon>
        {{ t("page.chat.citationSources") }}
        <span class="src-count">{{ chatDone ? 2 : 0 }}</span>
      </div>
      <div class="src-body">
        <div
          v-if="chatDone"
          class="src-list"
        >
          <div
            v-for="source in chatSources"
            :key="source.title"
            class="src-item"
          >
            <div class="src-title">
              {{ source.title }}
            </div>
            <div class="src-page">
              {{ source.page }}
            </div>
          </div>
        </div>
        <p
          v-else
          class="src-empty"
        >
          {{ t("page.chat.citationsFromAiAnswersWillAppear") }}
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../styles/knowledge-console-chat.css"></style>
