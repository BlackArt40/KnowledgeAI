-- 2026-11-30: 删除 `User.plan`（P4-3 起套餐属于 `Workspace.plan`）。
-- 代码引用已先清空：`billing/store.ts defaultSubscription` 改为读工作区套餐，
-- `db/persist/identity.ts` / `db/hydrate/identity.ts` 不再搬运该列。
-- 无需数据迁移：升级路径只写 `Workspace.plan`，本列自 V10 之后不再被业务写入。
-- AlterTable
ALTER TABLE "User" DROP COLUMN "plan";
