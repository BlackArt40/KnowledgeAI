-- 2026-12-01: `KnowledgeBase.color` 默认值不再生成 Next 版 Tailwind 类片段。
--
-- 背景：应用侧已在写路径收口（`kb/store.ts` 的 `normalizeKbColor` 只保留合法
-- CSS 颜色字面量，其余留空；seed 与水合也不再注入 `from-*`）。但列默认值仍是
-- `from-primary/15`，任何绕过应用层的插入都会重新引入无效值。
--
-- 只改默认值，不动存量数据：旧行仍保留各自的历史值，读取侧本来就不解析，
-- 前端 `kb-color.ts` 对不可用值回退到哈希调色板。无需数据迁移。
-- AlterTable
ALTER TABLE "KnowledgeBase" ALTER COLUMN "color" SET DEFAULT '';
