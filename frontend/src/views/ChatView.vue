<script setup lang="ts">
// 智能问答：SSE 流式对话（事件 sources/token/done 冻结）、markdown+引用 chips、
// 反馈/regenerate、归档/标签/共享、联网搜索、图片附件、导出 MD、空态示例问
// （按 KB 文档推导，规则在 lib/chat-suggestions）、追问建议、KB 推荐、深链接
// ?kb=&conv=。页面编排在 ./chat/useChatView（会话数据 + 消息流的两个子 composable）；模板 ref 与 Delete 图标留此。
import { ref } from "vue";
import { Delete } from "@element-plus/icons-vue";
import ConversationSidebar from "@/components/chat/ConversationSidebar.vue";
import SourcesPanel from "@/components/chat/SourcesPanel.vue";
import ChatHeader from "@/components/chat/ChatHeader.vue";
import ChatEmptyState from "@/components/chat/ChatEmptyState.vue";
import ChatComposer from "@/components/chat/ChatComposer.vue";
import ChatMessages from "@/components/chat/ChatMessages.vue";
import ChatTagDialog from "@/components/chat/ChatTagDialog.vue";
import { useChatView } from "./chat/useChatView";
import "@/styles/chat-view.css";

const scrollRef = ref<HTMLDivElement | null>(null);
const composerRef = ref<{ focus: () => void } | null>(null);
const {
  t, kbs, selectedKb, conversations, sharedConvs, archivedView, activeConv, messages,
  input, sending, attachments, webSearch, highlightN, confirmDeleteId, actionError,
  convDrawer, sourcesDrawer, recommendations, suggestions, tagTarget, tagOpen, selectedKbObj,
  activeIsShared, activeIsMine, activeCitations, lastFollowUps, loadConversation,
  newChat, removeConversation, setArchive, openTags, saveTags, toggleShare,
  stopGeneration, send, regenerate, onFeedback, pickImages, removeAttachment,
  exportConversation, onSendKeydown, sttListening, sttInterim, sttSupported,
  sttStart, sttStop,
} = useChatView(scrollRef, composerRef);
</script>

<template>
  <div class="chat-page">
    <p
      v-if="actionError"
      class="action-error"
      role="alert"
    >
      <span>{{ actionError }}</span>
      <button
        type="button"
        class="action-error-close"
        :aria-label="t('common.close')"
        @click="actionError = null"
      >
        ×
      </button>
    </p>

    <!-- 会话侧栏（桌面） -->
    <aside class="conv-side">
      <ConversationSidebar
        :conversations="conversations"
        :shared-convs="sharedConvs"
        :active-conv="activeConv"
        :archived-view="archivedView"
        @toggle-archived="archivedView = !archivedView"
        @new="newChat"
        @select="loadConversation"
        @remove="confirmDeleteId = $event"
        @archive="setArchive"
        @tags="openTags"
      />
    </aside>
    <!-- 会话抽屉（移动端） -->
    <el-drawer
      v-model="convDrawer"
      direction="ltr"
      size="280px"
      :title="t('page.chat.conversations')"
    >
      <ConversationSidebar
        :conversations="conversations"
        :shared-convs="sharedConvs"
        :active-conv="activeConv"
        :archived-view="archivedView"
        @toggle-archived="archivedView = !archivedView"
        @new="newChat(); convDrawer = false"
        @select="loadConversation"
        @remove="confirmDeleteId = $event"
        @archive="setArchive"
        @tags="openTags"
      />
    </el-drawer>

    <!-- 主区 -->
    <section class="chat-main">
      <ChatHeader
        :kbs="kbs"
        :selected-kb="selectedKb"
        :selected-kb-obj="selectedKbObj"
        :active-conv="activeConv"
        :messages-count="messages.length"
        :active-is-mine="activeIsMine"
        :active-is-shared="activeIsShared"
        @change-kb="selectedKb = $event"
        @open-drawer="convDrawer = true"
        @open-sources="sourcesDrawer = true"
        @export="exportConversation"
        @toggle-share="toggleShare"
      />

      <!-- 消息区 -->
      <div
        ref="scrollRef"
        class="msgs kai-scroll"
      >
        <ChatEmptyState
          v-if="messages.length === 0"
          :has-ready="!!(selectedKbObj && selectedKbObj.stats.ready > 0)"
          :suggestions="suggestions"
          @pick="send"
        />
        <ChatMessages
          :messages="messages"
          :last-follow-ups="lastFollowUps"
          :recommendations="recommendations"
          @cite="highlightN = $event"
          @regenerate="regenerate"
          @feedback="(id, v, note) => onFeedback(id, v, note)"
          @pick="send"
          @select-recommendation="selectedKb = $event; recommendations = []"
        />
      </div>

      <!-- 输入区 -->
      <ChatComposer
        ref="composerRef"
        v-model="input"
        :sending="sending"
        :web-search="webSearch"
        :attachments="attachments"
        :stt-supported="sttSupported"
        :stt-listening="sttListening"
        :stt-interim="sttInterim"
        :placeholder="selectedKbObj ? t('page.chat.askTheKnowledgeBase', { extra: webSearch ? t('page.chat.clickToSwitchToThisKnowledge') : '' }) : t('page.chat.selectAKnowledgeBaseFirst')"
        :send-disabled="!input.trim() || !selectedKb"
        @update:web-search="webSearch = $event"
        @send="send()"
        @stop="stopGeneration"
        @attach="pickImages"
        @remove-attachment="removeAttachment"
        @toggle-stt="sttListening ? sttStop() : sttStart()"
        @keydown="onSendKeydown"
      />
    </section>

    <!-- 引用面板（桌面 xl） -->
    <aside class="sources-side">
      <SourcesPanel
        :citations="activeCitations"
        :highlight-n="highlightN"
        @cite="highlightN = $event"
      />
    </aside>
    <!-- 引用抽屉（移动端） -->
    <el-drawer
      v-model="sourcesDrawer"
      direction="rtl"
      size="300px"
      :title="t('page.chat.citationSources')"
    >
      <SourcesPanel
        :citations="activeCitations"
        :highlight-n="highlightN"
        @cite="highlightN = $event"
      />
    </el-drawer>

    <!-- 标签编辑 -->
    <ChatTagDialog
      :open="tagOpen"
      :title="tagTarget?.title ?? ''"
      :tags="tagTarget?.tags ?? []"
      @update:open="tagTarget = $event ? tagTarget : null"
      @save="saveTags"
    />

    <!-- 删除会话确认 -->
    <el-dialog
      :model-value="confirmDeleteId !== null"
      :title="t('page.chat.deleteConversation')"
      width="380px"
      @close="confirmDeleteId = null"
    >
      <p class="dialog-desc">
        {{ t("page.chat.areYouSureYouWantTo") }}
      </p>
      <template #footer>
        <el-button @click="confirmDeleteId = null">
          {{ t("common.cancel") }}
        </el-button>
        <el-button
          type="danger"
          :icon="Delete"
          @click="confirmDeleteId && removeConversation(confirmDeleteId); confirmDeleteId = null"
        >
          {{ t("common.delete") }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>
