// 实时演示台的场景状态 + 时间轴（P1-5：从 KnowledgeConsole.vue 拆出的 composable）。
// 纯展示，无 API 调用；文案 key 复用登录后页面（page.hero / page.dashboard /
// page.chat / page.agent / page.app-shell）。rootEl 由 SFC 传入（模板 ref 留在
// 组件里，避免 maybe-ref 绑定歧义）。
import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  TrendCharts, MagicStick, ChatDotRound, User, Odometer, Key, Setting, Collection,
} from "@element-plus/icons-vue";

export type ConsoleScene = "dashboard" | "kb" | "chat" | "agent";

export type ChatPhase = "idle" | "typing" | "sent" | "retrieving" | "streaming" | "done";

export function useKnowledgeConsole(rootEl: Ref<HTMLElement | null>) {
  const { t } = useTranslation();

  // 与登录后 AppShell 相同的导航项（文案直接复用 app-shell 的键，一字不差）
  const SCENES: { id: ConsoleScene; icon: object; labelKey: string }[] = [
    { id: "dashboard", icon: TrendCharts, labelKey: "page.app-shell.dashboard" },
    { id: "kb", icon: Collection, labelKey: "page.app-shell.knowledgeBase" },
    { id: "chat", icon: ChatDotRound, labelKey: "page.app-shell.qAndA" },
    { id: "agent", icon: MagicStick, labelKey: "page.app-shell.agentResearch" },
  ];

  // 仅作展示的导航项（营造与真实工作台一致的信息架构）
  const INERT_ITEMS: { icon: object; labelKey: string }[] = [
    { icon: User, labelKey: "page.app-shell.team" },
    { icon: Odometer, labelKey: "page.app-shell.usage" },
    { icon: Key, labelKey: "page.app-shell.apiKeys" },
    { icon: Setting, labelKey: "page.app-shell.settings" },
  ];

  // ── 进视口检测（只触发一次）─────────────────────────────────────────────
  const inView = ref(false);
  let observer: IntersectionObserver | null = null;

  onMounted(() => {
    const el = rootEl.value;
    if (!el || typeof IntersectionObserver === "undefined") {
      inView.value = true;
      playScene();
      return;
    }
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          inView.value = true;
          observer?.disconnect();
        }
      },
      { threshold: 0.2 }
    );
    observer.observe(el);
  });

  onBeforeUnmount(() => {
    observer?.disconnect();
    cancelTimeline?.();
  });

  // ── 减少动态效果 ────────────────────────────────────────────────────────
  const reduced = ref(false);
  let motionMedia: MediaQueryList | null = null;
  const syncMotion = () => {
    if (motionMedia) reduced.value = motionMedia.matches;
  };

  onMounted(() => {
    motionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");
    syncMotion();
    motionMedia.addEventListener("change", syncMotion);
  });

  onBeforeUnmount(() => motionMedia?.removeEventListener("change", syncMotion));

  // ── 场景切换 + 重播 ─────────────────────────────────────────────────────
  const scene = ref<ConsoleScene>("chat");
  const runId = ref(0);
  const activeLabelKey = computed(() => SCENES.find((s) => s.id === scene.value)!.labelKey);

  /** 模板只读 `scene`；切换/重播走函数，避免在模板里给解构出来的 ref 赋值。 */
  function selectScene(id: ConsoleScene) {
    scene.value = id;
  }
  function replay() {
    runId.value++;
  }

  // ── 时间轴调度器（毫秒级表；返回取消函数）────────────────────────────────
  function startTimeline(build: (later: (delayMs: number, fn: () => void) => void) => void): () => void {
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    build((delayMs, fn) => {
      timers.push(
        setTimeout(() => {
          if (!cancelled) fn();
        }, delayMs)
      );
    });
    return () => {
      cancelled = true;
      timers.forEach((timer) => clearTimeout(timer));
    };
  }

  /* ── 仪表盘场景 ───────────────────────────────────────────────────────── */
  const dashProgress = ref(0);
  const tasksShown = ref(0);
  const dashStats = computed(() => [
    { label: t("page.dashboard.qAndAThisMonth"), target: 128, chip: t("page.dashboard.usageNormal") },
    { label: t("page.dashboard.remainingQuota"), target: -1, chip: "Pro" }, // -1 = ∞
    { label: t("page.dashboard.knowledgeBase"), target: 41, chip: t("page.dashboard.created") },
    { label: t("page.dashboard.totalDocuments"), target: 32, chip: t("page.dashboard.indexed") },
  ]);

  /* ── 知识库场景 ───────────────────────────────────────────────────────── */
  const kbReady = ref<boolean[]>([false, false, false]);
  const allReady = computed(() => kbReady.value.every(Boolean));
  const kbNames = computed(() => [t("page.hero.productHandbook"), t("page.hero.operationsSop"), t("page.hero.apiDocs")]);

  /* ── 问答场景 ─────────────────────────────────────────────────────────── */
  const chatInput = ref("");
  const chatPhase = ref<ChatPhase>("idle");
  const typedAnswer = ref("");
  const chatDone = computed(() => chatPhase.value === "done");
  const chatSources = computed(() => [
    { title: t("page.hero.n2026AiTalentReport"), page: t("page.hero.page12") },
    { title: t("page.hero.industryHiringTrendsWhitepaper"), page: t("page.hero.page3") },
  ]);
  const chatQuestion = computed(() => t("page.hero.whatsTheJobOutlookForAi"));

  /* ── Agent 场景 ───────────────────────────────────────────────────────── */
  const agentStates = ref<number[]>([0, 0, 0, 0]); // 0 待开始 / 1 进行中 / 2 完成
  const reportReady = ref(false);
  const agentRunning = computed(() => agentStates.value.some((s) => s === 1));
  const agentSteps = computed(() => [t("page.agent.planning"), t("page.agent.search"), t("page.agent.analysis"), t("page.agent.writing")]);
  const agentTopic = computed(() => t("page.agent.n2026AiEngineerJobMarket"));

  /* ── 播放时间轴（场景/重播/视口/动效偏好变化时重建）────────────────────── */
  let cancelTimeline: (() => void) | null = null;

  function playScene() {
    cancelTimeline?.();
    const active = inView.value;
    const isReduced = reduced.value;
    const current = scene.value;

    if (current === "dashboard") {
      dashProgress.value = 0;
      tasksShown.value = 0;
      if (isReduced) {
        cancelTimeline = startTimeline((later) => later(0, () => { dashProgress.value = 1; tasksShown.value = 2; }));
        return;
      }
      if (!active) return;
      cancelTimeline = startTimeline((later) => {
        for (let i = 1; i <= 8; i++) later(250 + i * 90, () => (dashProgress.value = i / 8));
        later(1250, () => (tasksShown.value = 1));
        later(1550, () => (tasksShown.value = 2));
      });
    } else if (current === "kb") {
      kbReady.value = [false, false, false];
      if (isReduced) {
        cancelTimeline = startTimeline((later) => later(0, () => (kbReady.value = [true, true, true])));
        return;
      }
      if (!active) return;
      cancelTimeline = startTimeline((later) => {
        for (let i = 0; i < 3; i++) {
          later(450 + i * 550, () => (kbReady.value = kbReady.value.map((done, j) => (j === i ? true : done))));
        }
      });
    } else if (current === "chat") {
      const question = chatQuestion.value;
      const answer = t("page.hero.accordingToTheKnowledgeBaseDemand");
      chatInput.value = "";
      typedAnswer.value = "";
      chatPhase.value = "idle";
      if (isReduced) {
        cancelTimeline = startTimeline((later) =>
          later(0, () => {
            chatInput.value = "";
            typedAnswer.value = answer;
            chatPhase.value = "done";
          })
        );
        return;
      }
      if (!active) return;
      cancelTimeline = startTimeline((later) => {
        later(0, () => {
          chatInput.value = "";
          typedAnswer.value = "";
          chatPhase.value = "typing";
        });
        // 提问逐字输入
        const qStep = Math.max(14, Math.round(600 / question.length));
        for (let i = 1; i <= question.length; i++) {
          later(250 + i * qStep, () => (chatInput.value = question.slice(0, i)));
        }
        const questionEnd = 250 + question.length * qStep;
        later(questionEnd + 350, () => {
          chatInput.value = "";
          chatPhase.value = "sent";
        });
        later(questionEnd + 1000, () => (chatPhase.value = "retrieving"));
        // 回答流式输出（每 26ms 吐 3 个字符）
        const streamStart = questionEnd + 1900;
        later(streamStart, () => (chatPhase.value = "streaming"));
        const chunk = 3;
        const totalChunks = Math.ceil(answer.length / chunk);
        for (let c = 1; c <= totalChunks; c++) {
          later(streamStart + c * 26, () => (typedAnswer.value = answer.slice(0, c * chunk)));
        }
        later(streamStart + (totalChunks + 1) * 26 + 80, () => (chatPhase.value = "done"));
      });
    } else {
      agentStates.value = [0, 0, 0, 0];
      reportReady.value = false;
      if (isReduced) {
        cancelTimeline = startTimeline((later) => later(0, () => { agentStates.value = [2, 2, 2, 2]; reportReady.value = true; }));
        return;
      }
      if (!active) return;
      cancelTimeline = startTimeline((later) => {
        for (let i = 0; i < 4; i++) {
          later(400 + i * 600, () => (agentStates.value = agentStates.value.map((s, j) => (j === i ? 1 : s))));
          later(400 + i * 600 + 550, () => (agentStates.value = agentStates.value.map((s, j) => (j === i ? 2 : s))));
        }
        later(400 + 3 * 600 + 550 + 450, () => (reportReady.value = true));
      });
    }
  }

  watch([scene, runId, inView, reduced], () => playScene());

  return {
    t,
    scene,
    runId,
    selectScene,
    replay,
    SCENES,
    INERT_ITEMS,
    activeLabelKey,
    dashProgress,
    tasksShown,
    dashStats,
    kbReady,
    allReady,
    kbNames,
    chatInput,
    chatPhase,
    typedAnswer,
    chatDone,
    chatSources,
    chatQuestion,
    agentStates,
    reportReady,
    agentRunning,
    agentSteps,
    agentTopic,
  };
}
