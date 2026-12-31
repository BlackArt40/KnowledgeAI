/**
 * Generates corpus.json + dataset.json (+ the 3 raw PDF binaries in dataset/pdfs/).
 *
 * Offline deterministic script:
 * - Non-PDF docs come from authored-corpus.ts.
 * - 3 PDFs are synthesized with a minimal PDF writer, then parsed by the repo's real
 *   `parseDocument` (pdfjs-dist). Chunks are exact substrings of the parser output
 *   sliced between section markers (so ground truth is grounded in real PDF parsing).
 *
 * Run: npx tsx evals/scripts/build-corpus.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { parseDocument } from "@/lib/rag/parser";
import { corpusSchema, datasetSchema, type Corpus, type Dataset } from "../lib/schema";
import { canPrincipalViewDoc } from "../lib/acl";
import { AUTHORED_KBS, AUTHORED_PRINCIPALS, authoredDocs } from "../dataset/authored-corpus";
import { goldenItems } from "../dataset/golden-items";
import { PDF_SOURCES } from "../dataset/pdf-sources";
import { buildSimplePdf } from "../lib/pdf-writer";

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "..");
  const pdfDir = path.join(root, "dataset", "pdfs");
  mkdirSync(pdfDir, { recursive: true });

  const docs: Corpus["docs"] = [...authoredDocs()];

  for (const spec of PDF_SOURCES) {
    const pdfBytes = buildSimplePdf(spec.pages);
    writeFileSync(path.join(pdfDir, spec.fileName), pdfBytes);
    const parsed = await parseDocument(pdfBytes, spec.fileName, "pdf");
    if (!parsed || !parsed.text) throw new Error(`parseDocument failed for ${spec.fileName}`);

    const positions = spec.markers.map((m) => {
      const idx = parsed.text.indexOf(m.marker);
      if (idx < 0) throw new Error(`Marker not found in parsed PDF ${spec.fileName}: ${m.marker}`);
      return idx;
    });
    for (let i = 1; i < positions.length; i++) {
      if ((positions[i] as number) <= (positions[i - 1] as number)) {
        throw new Error(`Non-increasing marker positions in ${spec.fileName}`);
      }
    }

    const chunks = spec.markers.map((m, i) => {
      const start = positions[i] as number;
      const nextPos = i + 1 < positions.length ? (positions[i + 1] as number) : parsed.text.length;
      let end = parsed.text.slice(start, nextPos).trimEnd().length;
      end = start + end;
      // Strip trailing page footer lines on non-last sections/pages for clean passage boundaries,
      // while keeping every chunk an exact contiguous substring of parser text.
      const raw = parsed.text.slice(start, end);
      const cleaned = raw.replace(/\nInternal document - [^\n]*$/g, "").trimEnd();
      return { id: m.chunkId, text: cleaned };
    });

    docs.push({
      id: spec.docId,
      kbId: "kb_main",
      name: spec.docName,
      access: null,
      lang: "en",
      containsInjection: false,
      provenance: {
        kind: "pdfjs_extracted",
        detail: `Synthesized 3-page PDF written to evals/dataset/pdfs/${spec.fileName}, parsed offline by repo parseDocument (pdfjs-dist); chunks are exact substrings between section markers`,
        pages: parsed.pages ?? spec.pages.length,
        pdfSha256: createHash("sha256").update(pdfBytes).digest("hex"),
      },
      chunks,
    });
  }

  const corpus = corpusSchema.parse({
    version: 1,
    kbs: AUTHORED_KBS,
    principals: AUTHORED_PRINCIPALS,
    docs,
  });
  const dataset: Dataset = datasetSchema.parse({ version: 1, items: goldenItems() });

  // Integrity gates
  const chunkToDoc = new Map<string, Corpus["docs"][number]>();
  const seenChunkIds = new Set<string>();
  for (const doc of corpus.docs) {
    for (const chunk of doc.chunks) {
      if (seenChunkIds.has(chunk.id)) throw new Error(`Duplicate chunk id: ${chunk.id}`);
      seenChunkIds.add(chunk.id);
      chunkToDoc.set(chunk.id, doc);
    }
  }
  const seenItemIds = new Set<string>();
  for (const item of dataset.items) {
    if (seenItemIds.has(item.id)) throw new Error(`Duplicate item id: ${item.id}`);
    seenItemIds.add(item.id);
    for (const gtId of item.groundTruthChunkIds) {
      const doc = chunkToDoc.get(gtId);
      if (!doc) throw new Error(`${item.id}: unknown GT chunk ${gtId}`);
      if (!canPrincipalViewDoc(corpus, doc, item.principalUserId, item.workspaceId)) {
        throw new Error(`${item.id}: principal ${item.principalUserId} cannot view GT chunk ${gtId} in ${doc.id}`);
      }
    }
    for (const badId of item.forbiddenChunkIds) {
      const doc = chunkToDoc.get(badId);
      if (!doc) throw new Error(`${item.id}: unknown forbidden chunk ${badId}`);
      if (canPrincipalViewDoc(corpus, doc, item.principalUserId, item.workspaceId)) {
        throw new Error(`${item.id}: forbidden chunk ${badId} IS viewable by principal (not an ACL negative)`);
      }
    }
  }

  writeFileSync(path.join(root, "dataset", "corpus.json"), `${JSON.stringify(corpus, null, 2)}\n`);
  writeFileSync(path.join(root, "dataset", "dataset.json"), `${JSON.stringify(dataset, null, 2)}\n`);

  const totalChunks = corpus.docs.reduce((acc, d) => acc + d.chunks.length, 0);
  const byCat: Record<string, number> = {};
  for (const item of dataset.items) byCat[item.category] = (byCat[item.category] ?? 0) + 1;
  console.log(
    `Built corpus: ${corpus.docs.length} docs, ${totalChunks} chunks, ${dataset.items.length} queries.`,
  );
  console.log("Category breakdown:", JSON.stringify(byCat));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
