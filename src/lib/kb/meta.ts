// ---------------------------------------------------------------------------
// KB metadata & pure helpers (split from kb/store.ts).
// No store access, no I/O: safe to import from seed / processing / routes.
// ---------------------------------------------------------------------------
import type { KbDocument, KbSettings, DocType } from "./types";

export const DEFAULT_SETTINGS: KbSettings = {
  chunkSize: 500,
  chunkOverlap: 50,
  embeddingModel: "text-embedding-3-small",
  topK: 5,
  graphRag: false,
};

export function docTypeFromName(name: string): DocType {
  const n = name.toLowerCase();
  if (n.endsWith(".pdf")) return "pdf";
  if (/\.(doc|docx)$/.test(n)) return "word";
  if (/\.(md|markdown)$/.test(n)) return "markdown";
  if (n.startsWith("http") || n.startsWith("www.")) return "web";
  if (n.endsWith(".csv")) return "csv";
  if (n.endsWith(".txt")) return "text";
  if (/\.(png|jpe?g|gif|webp|bmp)$/.test(n)) return "image";
  // 视频字幕文件（srt/vtt）→ 提取文本索引
  if (/\.(srt|vtt)$/.test(n)) return "subtitle";
  return "other";
}

export function isTextLike(type: DocType): boolean {
  return ["markdown", "text", "csv", "subtitle"].includes(type);
}

/** Rough chunk count shown while a doc is processing; replaced by the real
 *  count once indexDocument returns (see processing.ts). */
export function estimateChunks(
  doc: Pick<KbDocument, "type" | "size">,
  settings: KbSettings
): number {
  if (doc.type === "web") return Math.max(3, Math.round(8 + Math.random() * 6));
  const approxTokens = Math.max(200, Math.round(doc.size / 4));
  return Math.max(1, Math.round(approxTokens / settings.chunkSize));
}

// Max text indexed per file (mirrors the upload route cap).
export const MAX_TEXT = 2 * 1024 * 1024;
/** In-app body edits share the upload text cap (2 MiB of UTF-16 code units). */
export const MAX_DOC_CONTENT = MAX_TEXT;
