-- 2026-12-16（第 2 批·数据正确性）：KnowledgeBase 展示字段收敛。
--
-- 1) `desc` 是死列：应用侧字段 `desc` 一直写/读的是 `description`（persistKb /
--    hydrateKb），`desc` 列自建库以来从未被读取。两列并存会让后续写入悄悄
--    分叉（写 `desc` 的路径不会出现在读路径里），因此删除该列。
-- 2) `initial` 过去只存在内存（createKb 接收但不落库），列里的值全是建表默认
--    'K'；本批起 persistKb 会写真实值。历史行按 name 首字回填，否则重启水合后
--    所有知识库头像都会变成 'K'（旧版本水合取的就是 name 首字）。
--
-- 只动这两处，不触碰文档的版本列（KbDocument.version）。
-- 回滚：ALTER TABLE "KnowledgeBase" ADD COLUMN "desc" TEXT NOT NULL DEFAULT '';
--       （initial 回填无需回滚：旧代码不读该列，保留新值无副作用。）

-- AlterTable
ALTER TABLE "KnowledgeBase" DROP COLUMN "desc";

-- 历史行 initial 仍是建表默认 'K'：按 name 首字回填（与 createKb / 旧水合同口径）。
UPDATE "KnowledgeBase"
SET "initial" = left("name", 1)
WHERE "initial" = 'K'
  AND "name" <> ''
  AND left("name", 1) <> 'K';
