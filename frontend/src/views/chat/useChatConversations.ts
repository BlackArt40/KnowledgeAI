// 智能问答 · 会话与知识库数据层（从 useChatView 拆出）。
// 负责：KB 列表/选择、会话列表与共享会话、归档/标签/共享/删除、示例问题推导、
// KB 推荐。消息流式与输入状态在 useChatMessages；页面编排在 useChatView。
import { computed, ref, type Ref } from "vue";
import { errorMessage } from "@/api/client";
import {
  fetchKbs,
  fetchKbDetail,
  fetchKbRecommendations,
  type KbListItem,
} from "@/api/kb";
import {
  fetchConversations,
  fetchSharedConversations,
  deleteConversation,
  patchConversation,
  type ConvLite,
  type SharedConv,
} from "@/api/chat";
import { kbSuggestions, type ChatTFunc } from "@/lib/domain/chat-suggestions";
import type { ChatMsg, ChatRecommendation } from "@/lib/domain/chat-types";

export interface ChatKb extends KbListItem {
  settings?: { topK: number };
}

export interface ChatConversationDeps {
  t: ChatTFunc;
  selectedKb: Ref<string>;
  activeConv: Ref<string | null>;
  messages: Ref<ChatMsg[]>;
  actionError: Ref<string | null>;
}

export function useChatConversations(deps: ChatConversationDeps) {
  const { t, selectedKb, activeConv, messages, actionError } = deps;

  const kbs = ref<ChatKb[]>([]);
  const conversations = ref<ConvLite[]>([]);
  const sharedConvs = ref<SharedConv[]>([]);
  const archivedView = ref(false);
  const recommendations = ref<ChatRecommendation[]>([]);
  const suggestions = ref<string[]>([]);
  const tagTarget = ref<{ id: string; title: string; tags: string[] } | null>(null);
  const tagOpen = computed(() => tagTarget.value !== null);

  const selectedKbObj = computed(() => kbs.value.find((k) => k.id === selectedKb.value));
  const activeIsShared = computed(
    () => activeConv.value !== null && sharedConvs.value.some((c) => c.id === activeConv.value)
  );
  const activeIsMine = computed(
    () => activeConv.value !== null && conversations.value.some((c) => c.id === activeConv.value)
  );

  async function refreshKbs(kbParam: string) {
    try {
      kbs.value = (await fetchKbs()) as ChatKb[];
      if (kbs.value.length > 0 && !selectedKb.value) {
        const fromUrl = kbParam ? kbs.value.find((k) => k.id === kbParam) : null;
        selectedKb.value = fromUrl ? fromUrl.id : kbs.value[0].id;
      }
    } catch {
      /* offline: keep view */
    }
  }

  async function refreshShared() {
    try {
      sharedConvs.value = await fetchSharedConversations();
    } catch {
      sharedConvs.value = [];
    }
  }

  function refreshConversations(): Promise<void> {
    if (!selectedKb.value) return Promise.resolve();
    return fetchConversations(selectedKb.value, archivedView.value)
      .then((cs) => {
        conversations.value = cs;
      })
      .catch(() => {});
  }

  async function loadSuggestions(kbId: string) {
    if (!kbId) {
      suggestions.value = [];
      return;
    }
    try {
      const d = await fetchKbDetail(kbId);
      suggestions.value = kbSuggestions(d.docs ?? [], d.kb?.name ?? "", t);
    } catch {
      suggestions.value = [];
    }
  }

  async function loadRecommendations(query: string) {
    if (!selectedKb.value) return;
    try {
      recommendations.value = await fetchKbRecommendations(query, selectedKb.value);
    } catch {
      // 401 由 api client 统一跳登录；其它失败按“无推荐”处理
      recommendations.value = [];
    }
  }

  async function removeConversation(id: string) {
    actionError.value = null;
    try {
      await deleteConversation(id);
    } catch (e) {
      // 先落库再改 UI：删除失败时保留条目并提示，避免本地消失服务端仍存在
      actionError.value = errorMessage(e, t("common.requestFailed"));
      return;
    }
    conversations.value = conversations.value.filter((c) => c.id !== id);
    if (activeConv.value === id) {
      activeConv.value = null;
      messages.value = [];
    }
  }

  async function setArchive(id: string, archived: boolean) {
    actionError.value = null;
    let ok = false;
    try {
      await patchConversation(id, { archived });
      ok = true;
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
    void refreshConversations();
    if (ok && activeConv.value === id && archived) {
      activeConv.value = null;
      messages.value = [];
    }
  }

  function openTags(id: string) {
    const c = conversations.value.find((x) => x.id === id);
    tagTarget.value = { id, title: c?.title ?? t("page.chat.conversation"), tags: c?.tags ?? [] };
  }

  async function saveTags(tags: string[]) {
    if (!tagTarget.value) return;
    actionError.value = null;
    try {
      await patchConversation(tagTarget.value.id, { tags });
    } catch (e) {
      // 失败保留弹窗内容，用户可直接重试
      actionError.value = errorMessage(e, t("common.requestFailed"));
      return;
    }
    tagTarget.value = null;
    void refreshConversations();
  }

  async function toggleShare() {
    if (!activeConv.value) return;
    actionError.value = null;
    try {
      await patchConversation(activeConv.value, { shared: !activeIsShared.value });
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
    void refreshConversations();
    void refreshShared();
  }

  return {
    kbs,
    conversations,
    sharedConvs,
    archivedView,
    recommendations,
    suggestions,
    tagTarget,
    tagOpen,
    selectedKbObj,
    activeIsShared,
    activeIsMine,
    refreshKbs,
    refreshShared,
    refreshConversations,
    loadSuggestions,
    loadRecommendations,
    removeConversation,
    setArchive,
    openTags,
    saveTags,
    toggleShare,
  };
}
