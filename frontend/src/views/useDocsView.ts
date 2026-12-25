// /docs API 参考页状态与交互：拉取 OpenAPI 规范、关键词过滤、scroll-spy 高亮、
// hash 深链（忽略 Swagger 旧式 #/ 锚点但不报错）、示例语言偏好、页内临时 API Key、
// 密钥连通性校验，以及按需挂载的 Swagger 调试台（复用 mountSwaggerUi 单源装载器）。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useTranslation } from "i18next-vue";
import { apiUrl } from "@/api/client";
import { mountSwaggerUi } from "@/lib/ui/swagger";
import { parseOpenApiDocs, type ParsedDocs, type SampleLang } from "@/lib/domain/openapi-doc";

const LANGS: SampleLang[] = ["curl", "javascript", "python"];

function readStorage(kind: "local" | "session", key: string): string {
  try {
    return (kind === "local" ? localStorage : sessionStorage).getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStorage(kind: "local" | "session", key: string, value: string) {
  try {
    if (kind === "local") localStorage.setItem(key, value);
    else sessionStorage.setItem(key, value);
  } catch {
    /* storage disabled */
  }
}

export function useDocsView() {
  const { t } = useTranslation();

  const parsed = ref<ParsedDocs | null>(null);
  const loading = ref(true);
  const loadError = ref(false);
  const query = ref("");
  const activeId = ref("docs-overview");
  const mobileNavOpen = ref(false);

  const storedLang = readStorage("local", "kai-docs-lang");
  const lang = ref<SampleLang>(LANGS.includes(storedLang as SampleLang) ? (storedLang as SampleLang) : "curl");
  const apiKey = ref(readStorage("session", "kai-docs-key"));
  const verifyState = ref<"idle" | "loading" | "ok" | "fail">("idle");
  const verifyEmail = ref("");

  const mode = ref<"reference" | "swagger">("reference");
  const swaggerEverMounted = ref(false);
  const swaggerEl = ref<HTMLElement | null>(null);
  let swaggerCleanup: (() => void) | null = null;

  const baseUrl = (import.meta.env.VITE_API_BASE || window.location.origin).replace(/\/$/, "");

  const filteredGroups = computed(() => {
    if (!parsed.value) return [];
    const q = query.value.trim().toLowerCase();
    if (!q) return parsed.value.groups;
    return parsed.value.groups
      .map((g) => ({
        ...g,
        endpoints: g.endpoints.filter((ep) =>
          [ep.path, ep.summary, ep.description, ep.method, ep.tag, ep.scope]
            .join(" ")
            .toLowerCase()
            .includes(q)
        ),
      }))
      .filter((g) => g.endpoints.length > 0);
  });

  const totalCount = computed(
    () => parsed.value?.groups.reduce((sum, g) => sum + g.endpoints.length, 0) ?? 0
  );
  const hasFilter = computed(() => query.value.trim().length > 0);
  const noResults = computed(() => parsed.value !== null && filteredGroups.value.length === 0);

  let observer: IntersectionObserver | null = null;
  let observeTimer: ReturnType<typeof setTimeout> | null = null;

  function setupObserver() {
    if (observeTimer) clearTimeout(observeTimer);
    observeTimer = setTimeout(() => {
      observer?.disconnect();
      observer = null;
      if (mode.value !== "reference" || typeof IntersectionObserver === "undefined") return;
      const ids = ["docs-overview", "docs-errors"];
      for (const g of filteredGroups.value) for (const ep of g.endpoints) ids.push(ep.id);
      const els = ids.map((id) => document.getElementById(id)).filter((x): x is HTMLElement => Boolean(x));
      if (!els.length) return;
      observer = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((e) => e.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible.length > 0) activeId.value = visible[0].target.id;
        },
        { rootMargin: "-76px 0px -68% 0px", threshold: 0 }
      );
      els.forEach((el) => observer!.observe(el));
    }, 60);
  }

  function scrollToSection(id: string) {
    mode.value = "reference";
    activeId.value = id;
    mobileNavOpen.value = false;
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    if (window.location.hash !== `#${id}`) {
      try {
        window.history.replaceState(window.history.state, "", `#${id}`);
      } catch {
        /* ignore history failure */
      }
    }
  }

  function applyInitialHash() {
    const raw = window.location.hash.slice(1);
    if (!raw || raw.startsWith("/")) return;
    let id = raw;
    try {
      id = decodeURIComponent(raw);
    } catch {
      /* keep raw */
    }
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: "auto", block: "start" });
  }

  function onHashChange() {
    const raw = window.location.hash.slice(1);
    if (!raw || raw.startsWith("/")) return;
    const el = document.getElementById(raw);
    if (el) {
      activeId.value = raw;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  async function loadDocs() {
    loading.value = true;
    loadError.value = false;
    try {
      const res = await fetch(apiUrl("/api/openapi.json"));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      parsed.value = parseOpenApiDocs(json);
      await nextTick();
      applyInitialHash();
      setupObserver();
    } catch {
      loadError.value = true;
    } finally {
      loading.value = false;
    }
  }

  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function verifyKey() {
    const key = apiKey.value.trim();
    if (!key || verifyState.value === "loading") return;
    verifyState.value = "loading";
    try {
      const res = await fetch(apiUrl("/api/auth/me"), {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { user?: { email?: string } | null };
      verifyEmail.value = body.user?.email ?? "";
      verifyState.value = "ok";
    } catch {
      verifyState.value = "fail";
    }
  }

  watch(lang, (v) => writeStorage("local", "kai-docs-lang", v));
  watch(apiKey, (v) => {
    writeStorage("session", "kai-docs-key", v);
    verifyState.value = "idle";
    verifyEmail.value = "";
  });
  watch(query, () => setupObserver());

  watch(mode, async (m) => {
    if (m === "swagger") {
      swaggerEverMounted.value = true;
      await nextTick();
      if (!swaggerCleanup && swaggerEl.value) {
        swaggerCleanup = mountSwaggerUi(swaggerEl.value, apiUrl("/api/openapi.json"));
      }
    } else {
      setupObserver();
    }
  });

  let prevTitle = "";
  onMounted(() => {
    prevTitle = document.title;
    document.title = t("page.docs.apiDocsKnowledgeai");
    window.addEventListener("hashchange", onHashChange);
    void loadDocs();
  });

  onBeforeUnmount(() => {
    window.removeEventListener("hashchange", onHashChange);
    observer?.disconnect();
    if (observeTimer) clearTimeout(observeTimer);
    swaggerCleanup?.();
    document.title = prevTitle || document.title;
  });

  return {
    t,
    parsed,
    loading,
    loadError,
    query,
    hasFilter,
    noResults,
    filteredGroups,
    totalCount,
    activeId,
    lang,
    apiKey,
    verifyState,
    verifyEmail,
    mode,
    swaggerEverMounted,
    swaggerEl,
    baseUrl,
    mobileNavOpen,
    loadDocs,
    copyText,
    scrollToSection,
    verifyKey,
  };
}
