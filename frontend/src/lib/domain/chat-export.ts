// Pure markdown export for a chat conversation (unit-testable, no DOM).
import type { ChatMsg } from "./chat-types";

export type ChatTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export interface ConversationMarkdownOptions {
  t: ChatTranslateFn;
  /** i18next language tag ("en" | "zh-CN" | ...). */
  language?: string;
}

/** Build the downloadable markdown transcript of a conversation. */
export function buildConversationMarkdown(
  messages: ChatMsg[],
  convId: string,
  opts: ConversationMarkdownOptions
): string {
  const { t, language } = opts;
  const lines: string[] = [];
  lines.push(t("page.chat.conversationExport"));
  lines.push("");
  lines.push(
    t("page.chat.exported", {
      time: new Date().toLocaleString(language === "en" ? "en-US" : "zh-CN"),
    })
  );
  lines.push(t("page.chat.conversationId", { id: convId }));
  lines.push("");
  lines.push("---");
  lines.push("");
  for (const m of messages) {
    if (m.role === "user") {
      lines.push(t("page.chat.user"));
      lines.push("");
      lines.push(m.content);
      lines.push("");
    } else {
      lines.push(t("page.chat.assistant"));
      lines.push("");
      const cleanText = m.content.replace(/\[(\d+)\]/g, (_, n) => `[[${n}]](#ref-${n})`);
      lines.push(cleanText);
      lines.push("");
      if (m.citations && m.citations.length > 0) {
        lines.push(t("page.chat.sourcesHeading"));
        lines.push("");
        for (const c of m.citations) {
          lines.push(
            t("page.chat.voiceInput", {
              n: c.n,
              doc: c.docName,
              idx: c.chunkIndex + 1,
              pct: (c.score * 100).toFixed(0),
            })
          );
          lines.push(`  > ${c.snippet.replace(/\n/g, " ")}`);
        }
        lines.push("");
      }
      if (m.followUps && m.followUps.length > 0) {
        lines.push(t("page.chat.followUpsHeading"));
        lines.push("");
        for (const f of m.followUps) lines.push(`- ${f}`);
        lines.push("");
      }
    }
    lines.push("---");
    lines.push("");
  }
  return lines.join("\n");
}
