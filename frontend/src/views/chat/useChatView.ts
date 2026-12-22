// 智能问答页面编排层：组合会话数据（useChatConversations）与消息/流式交互
// （useChatMessages），并持有跨两者的共享状态（选中 KB、当前会话、消息列表、
// 错误横幅）、页面 UI 状态（抽屉/确认弹窗/引用高亮）、深链接与导出/语音入口。
// scrollRef / composerRef 由 SFC 声明并传入（模板 ref 留在组件里）。
import { computed, onMounted, ref, watch, type Ref } from "vue";
import { useRoute } from "vue-router";
import { useTranslation } from "i18next-vue";
import { useSpeechRecognition } from "@/lib/ui/use-speech";
import { buildConversationMarkdown } from "@/lib/domain/chat-export";
import type { ChatTFunc } from "@/lib/domain/chat-suggestions";
import type { ChatMsg } from "@/lib/domain/chat-types";
import { useChatConversations } from "./useChatConversations";
import { useChatMessages } from "./useChatMessages";

export type { ChatKb } from "./useChatConversations";

export function useChatView(
  scrollRef: Ref<HTMLDivElement | null>,
  composerRef: Ref<{ focus: () => void } | null>
) {
  const { t: translateT, i18next } = useTranslation();
  const t = translateT as unknown as ChatTFunc;
  const route = useRoute();

  // Shared cross-composable state.
  const selectedKb = ref("");
  const activeConv = ref<string | null>(null);
  const messages = ref<ChatMsg[]>([]);
  const actionError = ref<string | null>(null);
  const pendingConv = ref<string | null>(null);

  // Page UI state.
  const confirmDeleteId = ref<string | null>(null);
  const convDrawer = ref(false);
  const sourcesDrawer = ref(false);

  const conv = useChatConversations({ t, selectedKb, activeConv, messages, actionError });
  const msg = useChatMessages({
    t,
    selectedKb,
    selectedKbObj: conv.selectedKbObj,
    activeConv,
    messages,
    actionError,
    activeIsShared: conv.activeIsShared,
    refreshConversations: conv.refreshConversations,
    loadRecommendations: conv.loadRecommendations,
    scrollRef,
    composerRef,
  });

  const activeCitations = computed(
    () =>
      [...messages.value]
        .reverse()
        .find((m) => m.role === "assistant" && m.citations && m.citations.length > 0)?.citations ?? []
  );
  const lastFollowUps = computed(() => {
    const last = messages.value[messages.value.length - 1];
    return last && last.role === "assistant" && !last.streaming && last.followUps?.length ? last.followUps : [];
  });

  async function loadConversation(id: string) {
    convDrawer.value = false;
    await msg.loadConversation(id);
  }

  onMounted(() => {
    const kbParam = typeof route.query.kb === "string" ? route.query.kb : "";
    const convParam = typeof route.query.conv === "string" ? route.query.conv : "";
    if (convParam) pendingConv.value = convParam;
    void conv.refreshKbs(kbParam);
    void conv.refreshShared();
  });

  watch(selectedKb, (kb) => {
    if (!kb) return;
    activeConv.value = null;
    messages.value = [];
    void conv.refreshConversations().then(() => {
      // 深链接 ?conv=：会话列表就绪后加载目标会话
      if (pendingConv.value) {
        const id = pendingConv.value;
        pendingConv.value = null;
        void loadConversation(id);
      }
    });
    void conv.loadSuggestions(kb);
  });

  watch(conv.archivedView, () => {
    activeConv.value = null;
    messages.value = [];
    void conv.refreshConversations();
  });

  // V8：语音输入（STT）——中间转写实时上屏，终稿自动发送（同语义）。
  // 不支持 Web Speech API 的浏览器（headless）supported=false，按钮隐藏。
  const {
    listening: sttListening,
    interim: sttInterim,
    supported: sttSupported,
    start: sttStart,
    stop: sttStop,
  } = useSpeechRecognition({
    onFinalText: (text) => void msg.send(text),
    onError: () => {},
  });

  function exportConversation() {
    if (!activeConv.value) return;
    const markdown = buildConversationMarkdown(messages.value, activeConv.value, {
      t,
      language: i18next.language,
    });
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `conversation-${activeConv.value.slice(-8)}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return {
    t,
    kbs: conv.kbs,
    selectedKb,
    conversations: conv.conversations,
    sharedConvs: conv.sharedConvs,
    archivedView: conv.archivedView,
    activeConv,
    messages,
    input: msg.input,
    sending: msg.sending,
    attachments: msg.attachments,
    webSearch: msg.webSearch,
    highlightN: msg.highlightN,
    confirmDeleteId,
    actionError,
    convDrawer,
    sourcesDrawer,
    recommendations: conv.recommendations,
    suggestions: conv.suggestions,
    tagTarget: conv.tagTarget,
    tagOpen: conv.tagOpen,
    selectedKbObj: conv.selectedKbObj,
    activeIsShared: conv.activeIsShared,
    activeIsMine: conv.activeIsMine,
    activeCitations,
    lastFollowUps,
    loadConversation,
    newChat: msg.newChat,
    removeConversation: conv.removeConversation,
    setArchive: conv.setArchive,
    openTags: conv.openTags,
    saveTags: conv.saveTags,
    toggleShare: conv.toggleShare,
    stopGeneration: msg.stopGeneration,
    send: msg.send,
    regenerate: msg.regenerate,
    onFeedback: msg.onFeedback,
    pickImages: msg.pickImages,
    removeAttachment: msg.removeAttachment,
    exportConversation,
    onSendKeydown: msg.onSendKeydown,
    sttListening,
    sttInterim,
    sttSupported,
    sttStart,
    sttStop,
  };
}
