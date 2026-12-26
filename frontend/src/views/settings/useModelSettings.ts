// 设置 → AI 模型（ModelSettings）状态与动作：
// 预设联动预填 Base URL / 推荐模型 / Key 提示（切服务商清空 Key 不复用）；
// Base URL 实时归一化预览（# 逃逸阀、去 /chat/completions 后缀、自动补 /v1）；
// 拉取远程 /models + 可搜索点选列表（拉取失败允许手动填 ID 继续）；
// 保存前草稿测试（不保存直接测 {baseUrl, apiKey, chatModel}）；
// 新增/编辑双模弹窗（编辑留空保留原密钥；名称留空由后端自动命名）。
import { computed, onMounted, reactive, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  fetchModels, patchModel, removeModel, testModel, createModel, testModelDraft, fetchModelList,
  type ModelConfigSafe, type ProviderPreset, type ModelTestResult,
} from "@/api/models";
import { errorMessage } from "@/api/client";
import {
  classifyModelError, dedupeModelIds, normalizeBaseUrl, parseErrorShape, type ModelErrorCode, type UrlNote,
} from "@/lib/domain/model-form";

interface FormState {
  name: string;
  provider: string;
  apiKey: string;
  baseUrl: string;
  chatModel: string;
  isDefault: boolean;
}

interface FeedbackItem {
  ok: boolean;
  text: string;
}

export function useModelSettings() {
  const { t, i18next } = useTranslation();

  const models = ref<ModelConfigSafe[]>([]);
  const providers = ref<ProviderPreset[]>([]);
  const loading = ref(true);
  const actionError = ref<string | null>(null);
  const busyRowId = ref<string | null>(null);
  const testingId = ref<string | null>(null);
  const testResults = reactive<Record<string, FeedbackItem>>({});

  const showForm = ref(false);
  const editingId = ref<string | null>(null);
  const editingMaskedKey = ref("");
  const form = ref<FormState>({ name: "", provider: "deepseek", apiKey: "", baseUrl: "", chatModel: "", isDefault: true });
  const formError = ref("");
  const addBusy = ref(false);

  const fetchBusy = ref(false);
  const fetchSummary = ref("");
  const fetchError = ref("");
  const remoteModels = ref<string[]>([]);
  const fetchedChatIds = ref<string[]>([]);
  const modelFilter = ref("");

  const draftTesting = ref(false);
  const draftTest = ref<FeedbackItem | null>(null);

  const currentPreset = computed(() => providers.value.find((p) => p.id === form.value.provider));
  const dialogTitle = computed(() =>
    editingId.value ? t("page.model-settings.editModelTitle") : t("page.model-settings.addModel")
  );

  const urlNorm = computed(() => normalizeBaseUrl(form.value.baseUrl));
  const previewChatUrl = computed(() => (form.value.baseUrl.trim() ? urlNorm.value.chatUrl : ""));
  const urlNoteTexts = computed(() => {
    const labels: Partial<Record<UrlNote, string>> = {
      addedV1: t("page.model-settings.urlNoteAddedV1"),
      strippedSuffix: t("page.model-settings.urlNoteStrippedSuffix"),
      literalHash: t("page.model-settings.urlNoteLiteralHash"),
      invalidUrl: t("page.model-settings.urlInvalidNote"),
    };
    return urlNorm.value.notes
      .map((n) => labels[n])
      .filter((x): x is string => Boolean(x));
  });
  const isLocalhostUrl = computed(() => /localhost|127\.0\.0\.1/i.test(form.value.baseUrl));

  const namePlaceholder = computed(() => {
    const model = form.value.chatModel.trim();
    const providerName = currentPreset.value?.name ?? form.value.provider;
    return model ? `${providerName} · ${model}` : providerName;
  });

  const chatOptions = computed(() =>
    dedupeModelIds([
      ...(currentPreset.value?.chatModels ?? []),
      ...fetchedChatIds.value,
      form.value.chatModel,
    ])
  );

  const filteredRemoteModels = computed(() => {
    const q = modelFilter.value.trim().toLowerCase();
    const list = q ? remoteModels.value.filter((m) => m.toLowerCase().includes(q)) : remoteModels.value;
    return list.slice(0, 80);
  });

  function errorHintKey(code: ModelErrorCode): string {
    switch (code) {
      case "http400": return "page.model-settings.errHintHttp400";
      case "http401": return "page.model-settings.errHintHttp401";
      case "http403": return "page.model-settings.errHintHttp403";
      case "http404": return "page.model-settings.errHintHttp404";
      case "http429": return "page.model-settings.errHintHttp429";
      case "http5xx": return "page.model-settings.errHintHttp5xx";
      case "network": return "page.model-settings.errHintNetwork";
      case "baseUrlBlocked": return "page.model-settings.errHintBaseUrl";
      default: return "";
    }
  }

  function formatFailure(err: unknown): string {
    const shape = parseErrorShape(err);
    const code = classifyModelError(shape.message, shape.status);
    const key = errorHintKey(code);
    const hint = key ? t(key) : "";
    if (hint && shape.message) return `${hint} [${shape.message}]`;
    return hint || shape.message || t("page.model-settings.networkError");
  }

  function formatSuccess(res: ModelTestResult): string {
    return t("page.model-settings.connectedMs", {
      reply: res.reply ? ` - ${res.reply.slice(0, 60)}` : "",
      latency: res.latency ?? 0,
    });
  }

  function formatTestTime(ts: number | null): string {
    if (!ts) return "";
    return new Date(ts).toLocaleString(i18next.language === "en" ? "en-US" : "zh-CN", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  }

  function canonicalBaseUrl(): string {
    return normalizeBaseUrl(form.value.baseUrl).baseUrl || form.value.baseUrl.trim();
  }

  function resetTransientStates() {
    formError.value = "";
    fetchBusy.value = false;
    fetchSummary.value = "";
    fetchError.value = "";
    remoteModels.value = [];
    fetchedChatIds.value = [];
    modelFilter.value = "";
    draftTesting.value = false;
    draftTest.value = null;
  }

  function applyPresetDefaults(providerId: string) {
    const preset = providers.value.find((p) => p.id === providerId) ?? providers.value[0];
    form.value.baseUrl = preset?.baseUrl ?? "";
    form.value.chatModel = preset?.chatModels?.[0] ?? "";
  }

  async function refresh() {
    try {
      const d = await fetchModels();
      models.value = d.models ?? [];
      providers.value = d.providers ?? [];
      if (!providers.value.some((p) => p.id === form.value.provider)) {
        applyPresetDefaults(providers.value[0]?.id ?? "openai");
      }
    } catch (e) {
      actionError.value = errorMessage(e, t("common.requestFailed"));
    } finally {
      loading.value = false;
    }
  }

  function openAdd() {
    resetTransientStates();
    editingId.value = null;
    editingMaskedKey.value = "";
    const firstId = currentPreset.value?.id ?? "deepseek";
    form.value = {
      name: "", provider: providers.value.some((p) => p.id === firstId) ? firstId : (providers.value[0]?.id ?? "deepseek"),
      apiKey: "", baseUrl: "", chatModel: "", isDefault: true,
    };
    applyPresetDefaults(form.value.provider);
    showForm.value = true;
  }

  function openEdit(m: ModelConfigSafe) {
    resetTransientStates();
    editingId.value = m.id;
    editingMaskedKey.value = m.hasKey ? m.apiKeyMasked : "";
    form.value = {
      name: m.name, provider: m.provider, apiKey: "", baseUrl: m.baseUrl,
      chatModel: m.chatModel, isDefault: m.isDefault,
    };
    showForm.value = true;
  }

  function onProviderChange(id: string) {
    form.value.name = "";
    applyPresetDefaults(id);
    form.value.apiKey = ""; // 切换服务商不复用上一家密钥
    fetchSummary.value = "";
    fetchError.value = "";
    remoteModels.value = [];
    fetchedChatIds.value = [];
    draftTest.value = null;
    formError.value = "";
  }

  function trimKey() {
    form.value.apiKey = form.value.apiKey.trim();
  }

  function localValidationError(requireKey: boolean): string {
    if (urlNorm.value.notes.includes("invalidUrl") || !form.value.baseUrl.trim()) {
      return urlNorm.value.notes.includes("invalidUrl")
        ? t("page.model-settings.urlInvalidNote")
        : t("page.model-settings.baseUrlRequired");
    }
    if (!form.value.chatModel.trim()) return t("page.model-settings.chatModelRequired");
    if (requireKey && currentPreset.value?.needsKey !== false && !form.value.apiKey.trim()) {
      return t("page.model-settings.apiKeyRequired");
    }
    return "";
  }

  async function runDraftTest() {
    formError.value = "";
    const err = localValidationError(false);
    if (err) {
      formError.value = err;
      return;
    }
    draftTesting.value = true;
    draftTest.value = null;
    try {
      const res = await testModelDraft({
        baseUrl: canonicalBaseUrl(),
        apiKey: form.value.apiKey.trim() || undefined,
        chatModel: form.value.chatModel.trim(),
      });
      draftTest.value = { ok: true, text: formatSuccess(res) };
    } catch (e) {
      draftTest.value = { ok: false, text: formatFailure(e) };
    } finally {
      draftTesting.value = false;
    }
  }

  async function fetchRemote() {
    formError.value = "";
    fetchSummary.value = "";
    fetchError.value = "";
    if (urlNorm.value.notes.includes("invalidUrl") || !form.value.baseUrl.trim()) {
      fetchError.value = t("page.model-settings.baseUrlRequired");
      return;
    }
    fetchBusy.value = true;
    try {
      const res = await fetchModelList({
        baseUrl: canonicalBaseUrl(),
        apiKey: form.value.apiKey.trim() || undefined,
      });
      remoteModels.value = dedupeModelIds(res.models ?? []);
      fetchedChatIds.value = dedupeModelIds(res.chat ?? []);
      fetchSummary.value = t("page.model-settings.fetchedModelsChatEmbeddingMs", {
        count: res.count ?? remoteModels.value.length,
        chat: fetchedChatIds.value.length,
        emb: (res.embedding ?? []).length,
        latency: res.latency ?? 0,
      });
      if (!form.value.chatModel.trim() && fetchedChatIds.value.length > 0) {
        form.value.chatModel = fetchedChatIds.value[0];
      }
    } catch (e) {
      fetchError.value = formatFailure(e);
    } finally {
      fetchBusy.value = false;
    }
  }

  async function submit() {
    formError.value = "";
    const err = localValidationError(!editingId.value);
    if (err) {
      formError.value = err;
      return;
    }
    addBusy.value = true;
    const baseUrl = canonicalBaseUrl();
    try {
      if (!editingId.value) {
        const created = await createModel({
          name: form.value.name.trim() || undefined,
          provider: form.value.provider,
          apiKey: form.value.apiKey.trim() || undefined,
          baseUrl,
          chatModel: form.value.chatModel.trim(),
        });
        if (created.model?.id) {
          await patchModel(created.model.id, { enabled: true, isDefault: form.value.isDefault });
        }
      } else {
        const patch: Record<string, unknown> = {
          name: form.value.name.trim(),
          baseUrl,
          chatModel: form.value.chatModel.trim(),
        };
        // 编辑时留空 = 保留原密钥（store 传空串才会清空）
        if (form.value.apiKey.trim()) patch.apiKey = form.value.apiKey.trim();
        if (form.value.isDefault) patch.isDefault = true;
        await patchModel(editingId.value, patch);
      }
      showForm.value = false;
      await refresh();
    } catch (e) {
      formError.value = formatFailure(e);
      if (formError.value === t("page.model-settings.networkError")) {
        formError.value = errorMessage(e, t("page.model-settings.saveFailed"));
      }
    } finally {
      addBusy.value = false;
    }
  }

  async function patchRow(id: string, body: Record<string, unknown>) {
    actionError.value = null;
    busyRowId.value = id;
    try {
      await patchModel(id, body);
    } catch (e) {
      actionError.value = formatFailure(e);
    } finally {
      busyRowId.value = null;
    }
    await refresh();
  }

  async function toggleEnabled(m: ModelConfigSafe, val: string | number | boolean) {
    await patchRow(m.id, { enabled: !!val });
  }

  async function setDefault(m: ModelConfigSafe) {
    await patchRow(m.id, { isDefault: true, enabled: true });
  }

  async function runSavedTest(m: ModelConfigSafe) {
    actionError.value = null;
    testingId.value = m.id;
    try {
      const res = await testModel(m.id);
      testResults[m.id] = { ok: true, text: formatSuccess(res) };
    } catch (e) {
      testResults[m.id] = { ok: false, text: formatFailure(e) };
    } finally {
      testingId.value = null;
    }
    await refresh();
  }

  async function remove(id: string) {
    actionError.value = null;
    busyRowId.value = id;
    try {
      await removeModel(id);
      delete testResults[id];
    } catch (e) {
      actionError.value = formatFailure(e);
    } finally {
      busyRowId.value = null;
    }
    await refresh();
  }

  onMounted(refresh);

  return {
    t,
    models,
    providers,
    loading,
    actionError,
    busyRowId,
    testingId,
    testResults,
    showForm,
    editingId,
    editingMaskedKey,
    form,
    formError,
    addBusy,
    fetchBusy,
    fetchSummary,
    fetchError,
    remoteModels,
    modelFilter,
    filteredRemoteModels,
    draftTesting,
    draftTest,
    currentPreset,
    dialogTitle,
    previewChatUrl,
    urlNoteTexts,
    isLocalhostUrl,
    namePlaceholder,
    chatOptions,
    formatTestTime,
    openAdd,
    openEdit,
    onProviderChange,
    trimKey,
    runDraftTest,
    fetchRemote,
    submit,
    toggleEnabled,
    setDefault,
    runSavedTest,
    remove,
  };
}
