-- 退役死表 "KbChunk" 与 KnowledgeBase 冗余列 "desc"。
-- 注意：运行期 pgvector 表 kb_chunks（src/lib/rag/vector-store-pgvector.ts 维护）不在此删除，切勿混淆。
-- 先把 desc 中非空且未同步进 description 的值回填，再删列。
UPDATE "KnowledgeBase" SET "description" = "desc" WHERE ("description" IS NULL OR "description" = '') AND "desc" <> '';

DROP TABLE IF EXISTS "KbChunk";

ALTER TABLE "KnowledgeBase" DROP COLUMN "desc";
