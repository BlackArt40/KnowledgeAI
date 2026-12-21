// 聊天空态的示例问题推导（P1-5：从 ChatView.vue 拆出的纯函数，便于单测）。
// 规则：按 KB 内 ready 文档推导主题（web 文档先从 name/url 去噪提主题，
// 文件文档去扩展名/版本号/分隔符），最多 4 条，按固定模板生成问题；
// 无可用文档时回退到「围绕 KB 名称」的一条通用问题。
export type ChatTFunc = (k: string, vars?: Record<string, string | number>) => string;

const STOPWORDS = new Set([
  "docs", "documentation", "overview", "home", "index", "readme",
  "api", "app", "platform", "ai", "zh", "en", "www",
]);
const ERROR_TITLE = /(unavailable|redirect|not found|forbidden|denied|error|403|404|access|unavailable in region)/i;

export function brandFromHost(host: string): string {
  const parts = host.replace(/^www\./, "").split(".");
  // 末段是公共后缀（org/com/dev…），不参与品牌提取
  const labels = parts.length > 1 ? parts.slice(0, -1) : parts;
  const brand = labels.find((p) => p.length > 2 && !STOPWORDS.has(p.toLowerCase()));
  return brand || labels[labels.length - 1] || parts[0];
}

export function docTopic(doc: { name: string; type: string; url?: string }): string {
  if (doc.type === "web" && doc.url) {
    const brand = (() => {
      try {
        return brandFromHost(new URL(doc.url).hostname);
      } catch {
        return "";
      }
    })();
    const name = doc.name?.trim();
    if (name && !/^https?:\/\//i.test(name) && !ERROR_TITLE.test(name)) {
      const part = name.split(/[|｜\-–·]/).map((x) => x.trim()).find(Boolean) ?? name;
      const cleaned = part
        .replace(/\b(documentation|docs|overview|official|guide|tutorial)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned) return cleaned;
    }
    return brand || name || doc.url;
  }
  return (
    doc.name
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[_-]v?\d+(\.\d+)*$/i, "")
      .replace(/[_\-]+/g, " ")
      .trim() || doc.name
  );
}

const SUGGESTION_TEMPLATES: ((t: ChatTFunc, x: string) => string)[] = [
  (t, x) => t("page.chat.whatIsTheMainContentOf", { topic: x }),
  (t, x) => t("page.chat.whatAreTheKeyPointsOf", { topic: x }),
  (t, x) => t("page.chat.pleaseSummarize", { topic: x }),
  (t, x) => t("page.chat.whatUseCasesIsSuitableFor", { topic: x }),
];

export function kbSuggestions(
  docs: { name: string; type: string; url?: string; status: string }[],
  kbName: string,
  t: ChatTFunc
): string[] {
  const ready = docs.filter((d) => d.status === "ready");
  if (ready.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  let i = 0;
  for (const d of ready) {
    if (out.length >= 4) break;
    const topic = docTopic(d);
    if (!topic || seen.has(topic.toLowerCase())) continue;
    seen.add(topic.toLowerCase());
    out.push(SUGGESTION_TEMPLATES[i % SUGGESTION_TEMPLATES.length](t, topic));
    i++;
  }
  if (out.length === 0) out.push(t("page.chat.whatDoesTheKnowledgeBaseContain", { name: kbName }));
  return out;
}
