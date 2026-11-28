-- 2026-11-28: 文档级「向量缺失」标记。
-- 跨 embedding 空间（或向量后端故障）时切片与 BM25 已写入、向量写入被跳过，
-- 检索退化为纯关键词；UI 据此提示「重建索引」，重建流程会把它清零。
-- AlterTable
ALTER TABLE "KbDocument" ADD COLUMN     "vectorMissing" BOOLEAN NOT NULL DEFAULT false;
