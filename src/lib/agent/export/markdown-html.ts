// ---------------------------------------------------------------------------
// Server-side Markdown -> HTML renderer for the exported report document.
//
// P7-5 技术选型：渲染交给 markdown-it（与 frontend/src/lib/markdown.ts 同一
// 引擎），不再自研块级/行级解析器。`html: false` 保持原有的净化语义——报告里
// 出现的原始 HTML 一律转义。
// ---------------------------------------------------------------------------

import MarkdownIt from "markdown-it";

const md = new MarkdownIt({ html: false, linkify: false, breaks: false });

/** 转义 HTML（供打印模板拼引用列表等非 Markdown 字段使用）。
 *  与 markdown-it 内部实现同一套替换表；入参非字符串时按原实现抛错。 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// [n] 引用角标 -> 指向文末引用列表的锚点。markdown-it 没有引用标记语法，
// 在 text 渲染阶段补一条：行内 code 不经过 text 规则，所以
// `` `[1]` `` 这类示例代码不会被转成角标。
md.renderer.rules.text = (tokens, idx) =>
  md.utils
    .escapeHtml(tokens[idx].content)
    .replace(/\[(\d+)\]/g, (_m, n: string) => `<sup class="cite"><a href="#cite-${n}">[${n}]</a></sup>`);

/** Render a full markdown document to an HTML fragment string. */
export function renderMarkdownToHtml(markdown: string): string {
  return md.render(markdown).trim();
}
