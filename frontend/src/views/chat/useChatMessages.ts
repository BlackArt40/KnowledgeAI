// 智能问答 · 消息与流式交互层（从 useChatView 拆出）。
// 负责：消息列表、输入/附件/联网搜索、SSE 流式回答、停止/重新生成/反馈、
// 会话切换（loadConversation/newChat）、共享会话实时消息订阅、滚动跟随。
import { nextTick, onBeforeUnmount, ref, watch, type Ref } from "vue";
import { consumeSseStream } from "@kai/shared/sse";
import { extractLiveCitations } from "@/lib/domain/chat-citations";
import { streamRequest, errorMessage } from "@/api/client";
import { localizeApiError } from "@/lib/infra/error-text";
import { subscribeEvents } from "@/lib/infra/event-stream";
import {
  fetchConversation,
  submitFeedback,
  type Citation,
} from "@/api/chat";
import type { ChatTFunc } from "@/lib/domain/chat-suggestions";
import type { ChatMsg } from "@/lib/domain/chat-types";
import type { ChatKb } from "./useChatConversations";

export interface ChatMessageDeps {
  t: ChatTFunc;
  selectedKb: Ref<string>;
  selectedKbObj: { readonly value: ChatKb | undefined };
  activeConv: Ref<string | null>;
  messages: Ref<ChatMsg[]>;
  actionError: Ref<string | null>;
  activeIsShared: { readonly value: boolean };
  refreshConversations: () => Promise<void> | void;
  loadRecommendations: (query: string) => Promise<void> | void;
  scrollRef: Ref<HTMLDivElement | null>;
  composerRef: Ref<{ focus: () => void } | null>;
}

export function useChatMessages(deps: ChatMessageDeps) {
  const {
    t,
    selectedKb,
    selectedKbObj,
    activeConv,
    messages,
    actionError,
    activeIsShared,
    refreshConversations,
    loadRecommendations,
    scrollRef,
    composerRef,
  } = deps;

  const input = ref("");
  const sending = ref(false);
  const attachments = ref<{ mime: string; data: string; name: string }[]>([]);
  const fileInput = ref<HTMLInputElement | null>(null);
  const webSearch = ref(false);
  const highlightN = ref<number | null>(null);
  const abortRef = ref<AbortController | null>(null);
  const sendEpoch = ref(0);

  watch(messages, () => {
    void nextTick(() =>
      scrollRef.value?.scrollTo({ top: scrollRef.value.scrollHeight, behavior: "smooth" })
    );
  });

  // 切走页面时终止在途 SSE，避免继续写已卸载组件的状态并消耗 LLM 配额。
  onBeforeUnmount(() => {
    abortRef.value?.abort();
    abortRef.value = null;
  });

  // ── 共享会话实时消息（/api/chat/conversations/[id]/events）──────────
  // 只有「已共享」的会话可订阅（服务端对未共享会话返回 403，属于确定性失败，
  // subscribeEvents 会直接停止而不会重连）。
  let convEvents: { stop: () => void } | null = null;

  function onSharedMessage(event: Record<string, unknown>) {
    if (event.type !== "message") return;
    const m = event.message as
      | { id?: string; role?: "user" | "assistant"; content?: string; citations?: Citation[] }
      | undefined;
    if (!m?.id) return;
    if (messages.value.some((x) => x.serverId === m.id || x.id === m.id)) return;
    // 自己那股流的回声：本地已有条目，只补 serverId，不重复入列
    if (m.role === "assistant" && sending.value) {
      const streaming = messages.value.find((x) => x.streaming);
      if (streaming) {
        streaming.serverId = m.id;
        return;
      }
    }
    const echo = messages.value.find((x) => !x.serverId && x.role === m.role && x.content === m.content);
    if (echo) {
      echo.serverId = m.id;
      return;
    }
    messages.value = [
      ...messages.value,
      {
        id: m.id,
        serverId: m.id,
        role: m.role ?? "user",
        content: m.content ?? "",
        citations: m.citations,
        streaming: false,
      },
    ];
  }

  function subscribeSharedConv() {
    convEvents?.stop();
    convEvents = null;
    const id = activeConv.value;
    if (!id || !activeIsShared.value) return;
    convEvents = subscribeEvents(`/api/chat/conversations/${encodeURIComponent(id)}/events`, {
      onEvent: onSharedMessage,
      reconnectMs: 5000,
    });
  }

  watch([activeConv, activeIsShared], subscribeSharedConv);

  onBeforeUnmount(() => {
    convEvents?.stop();
    convEvents = null;
  });

  // ── 会话切换 ────────────────────────────────────────────────────────────
  function abortStream(): boolean {
    if (!abortRef.value) return false;
    abortRef.value.abort();
    abortRef.value = null;
    sending.value = false;
    return true;
  }

  async function loadConversation(id: string) {
    if (abortStream()) void refreshConversations();
    activeConv.value = id;
    highlightN.value = null;
    try {
      const history = await fetchConversation(id);
      messages.value = history.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        citations: m.citations,
        feedback: m.feedback,
        feedbackNote: m.feedbackNote,
        followUps: m.followUps,
        streaming: false,
        // 历史消息自带服务端 id
        serverId: m.id,
      }));
    } catch {
      /* ignore */
    }
  }

  function newChat() {
    if (abortStream()) void refreshConversations();
    activeConv.value = null;
    messages.value = [];
    input.value = "";
    highlightN.value = null;
    composerRef.value?.focus();
  }

  // ── SSE 流式问答 ────────────────────────────────────────────────────────
  async function streamAnswer(
    content: string,
    aiMsgId: string,
    epoch: number,
    opts?: { regenerate?: boolean; images?: { mime: string; data: string }[] }
  ) {
    const controller = new AbortController();
    abortRef.value = controller;
    let acc = "";
    let sourceChunks: { docId: string; docName: string; chunkIndex: number; snippet: string; score: number; url?: string; sourceType?: string }[] = [];
    try {
      const res = await streamRequest(
        "/api/chat",
        {
          kbId: selectedKb.value,
          query: content,
          conversationId: activeConv.value ?? undefined,
          webSearch: webSearch.value,
          ...(opts?.images && opts.images.length > 0 ? { images: opts.images } : {}),
          // regenerate 换参重试（高温 + 更宽检索），服务端同步替换旧答案
          ...(opts?.regenerate
            ? { regenerate: true, temperature: 0.7, topK: (selectedKbObj.value?.settings?.topK ?? 5) + 3 }
            : {}),
        },
        controller.signal
      );
      if (!res.ok || !res.body) {
        // 限流/权限/校验失败在 SSE 前以 JSON 返回 —— 按 code/状态本地化后展示
        const denied = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
        throw new Error(
          localizeApiError({ status: res.status, code: denied?.code, message: denied?.error }) ??
            t("page.chat.requestFailed")
        );
      }

      let convId = activeConv.value;
      await consumeSseStream(res, (data) => {
        const d = data as {
          type: string;
          text?: string;
          chunks?: typeof sourceChunks;
          conversationId?: string;
          citations?: Citation[];
          followUps?: string[];
          messageId?: string;
          message?: string;
          code?: string;
        };
        if (d.type === "sources") {
          sourceChunks = d.chunks ?? [];
        } else if (d.type === "token") {
          acc += d.text ?? "";
          const liveCites = extractLiveCitations(acc, sourceChunks);
          messages.value = messages.value.map((x) =>
            x.id === aiMsgId ? { ...x, content: acc, citations: liveCites.length > 0 ? liveCites : x.citations } : x
          );
        } else if (d.type === "done") {
          convId = d.conversationId ?? convId;
          messages.value = messages.value.map((x) =>
            x.id === aiMsgId
              ? {
                  ...x,
                  content: acc,
                  citations: d.citations,
                  followUps: d.followUps,
                  streaming: false,
                  ...(d.messageId ? { serverId: d.messageId } : {}),
                }
              : x
          );
        } else if (d.type === "error") {
          acc = acc || localizeApiError({ code: d.code, message: d.message }) || t("page.chat.generationFailedPleaseRetry");
          messages.value = messages.value.map((x) => (x.id === aiMsgId ? { ...x, content: acc, streaming: false } : x));
        }
      });
      // 中途未切走的才切到新会话并刷新侧栏（epoch 守卫）
      if (convId !== activeConv.value && sendEpoch.value === epoch) {
        activeConv.value = convId;
        void refreshConversations();
      } else if (sendEpoch.value === epoch) {
        void refreshConversations();
      }
    } catch (err) {
      // 用户主动停止：保留已流出的部分内容，不按错误处理
      const aborted = err instanceof DOMException && err.name === "AbortError";
      if (!aborted) {
        messages.value = messages.value.map((x) =>
          x.id === aiMsgId ? { ...x, content: acc || t("page.chat.generationFailedPleaseRetry"), streaming: false } : x
        );
      }
    } finally {
      abortRef.value = null;
    }
  }

  function stopGeneration() {
    abortStream();
    messages.value = messages.value.map((x) => (x.streaming ? { ...x, streaming: false } : x));
  }

  async function send(text?: string) {
    const content = (text ?? input.value).trim();
    if (!content || !selectedKb.value || sending.value) return;
    const withImages = attachments.value.length > 0 ? attachments.value.map(({ mime, data }) => ({ mime, data })) : undefined;
    input.value = "";
    attachments.value = [];
    sending.value = true;
    const userMsg: ChatMsg = { id: `u_${Date.now()}`, role: "user", content };
    const aiMsg: ChatMsg = { id: `a_${Date.now()}`, role: "assistant", content: "", streaming: true };
    messages.value = [...messages.value, userMsg, aiMsg];
    const epoch = ++sendEpoch.value;
    try {
      await streamAnswer(content, aiMsg.id, epoch, { images: withImages });
    } finally {
      if (epoch === sendEpoch.value) sending.value = false;
    }
    void loadRecommendations(content);
  }

  async function regenerate() {
    if (sending.value || !selectedKb.value) return;
    const lastUser = [...messages.value].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    const aiId = `a_${Date.now()}`;
    const copy = [...messages.value];
    if (copy[copy.length - 1]?.role === "assistant") copy.pop();
    copy.push({ id: aiId, role: "assistant", content: "", streaming: true });
    messages.value = copy;
    const epoch = ++sendEpoch.value;
    sending.value = true;
    try {
      await streamAnswer(lastUser.content, aiId, epoch, { regenerate: true });
    } finally {
      if (epoch === sendEpoch.value) sending.value = false;
    }
    void loadRecommendations(lastUser.content);
  }

  async function onFeedback(id: string, v: "up" | "down", note?: string) {
    const msg = messages.value.find((x) => x.id === id);
    if (!msg) return;
    const prev = { feedback: msg.feedback, feedbackNote: msg.feedbackNote };
    const toggleOff = msg.feedback === v;
    messages.value = messages.value.map((x) =>
      x.id === id
        ? x.feedback === v
          ? { ...x, feedback: undefined, feedbackNote: undefined }
          : { ...x, feedback: v, feedbackNote: note || undefined }
        : x
    );
    const serverId = msg.serverId;
    if (!serverId || !activeConv.value) return;
    actionError.value = null;
    try {
      await submitFeedback(activeConv.value, serverId, toggleOff ? null : v, note);
    } catch (e) {
      // 失败回滚本地反馈态并提示
      messages.value = messages.value.map((x) =>
        x.id === id ? { ...x, feedback: prev.feedback, feedbackNote: prev.feedbackNote } : x
      );
      actionError.value = errorMessage(e, t("common.requestFailed"));
    }
  }

  // ── 附件 ────────────────────────────────────────────────────────────────
  function pickImages(files: FileList | null) {
    if (!files) return;
    const list = [...files].filter((f) => f.type.startsWith("image/")).slice(0, 4 - attachments.value.length);
    for (const f of list) {
      const reader = new FileReader();
      reader.onload = () => {
        const data = String(reader.result ?? "").split(",")[1] ?? "";
        if (data) attachments.value = [...attachments.value, { mime: f.type || "image/png", data, name: f.name }];
      };
      reader.readAsDataURL(f);
    }
    if (fileInput.value) fileInput.value.value = "";
  }

  function removeAttachment(i: number) {
    attachments.value = attachments.value.filter((_, j) => j !== i);
  }

  function onSendKeydown(e: KeyboardEvent) {
    // IME 组合中的 Enter（确认候选词）不发送
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  return {
    input,
    sending,
    attachments,
    fileInput,
    webSearch,
    highlightN,
    loadConversation,
    newChat,
    stopGeneration,
    send,
    regenerate,
    onFeedback,
    pickImages,
    removeAttachment,
    onSendKeydown,
  };
}
