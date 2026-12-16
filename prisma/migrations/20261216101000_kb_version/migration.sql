-- P4-1 乐观并发：KnowledgeBase 的设置版本号此前只存在内存，进程重启后回到 1，
-- 客户端带着旧 baseVersion 的 PATCH 会持续收到 409。落库后重启保持计数。
--
-- 默认 1 = 历史行的首个 baseVersion（与水合侧的 `version ?? 1` 一致）。
-- 注意：这里是 KnowledgeBase.version，与 KbDocument.version（文档正文编辑的
-- 计数器）是两套独立字段，本迁移不触碰文档表。
-- 回滚：ALTER TABLE "KnowledgeBase" DROP COLUMN "version";

-- AlterTable
ALTER TABLE "KnowledgeBase" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
