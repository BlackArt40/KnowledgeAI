---
title: "ADR-0001：内存存储 + 写穿数据库"
description: 决策以内存 Store 为读路径事实源、Prisma 写穿持久化，分析备选方案与多实例约束
type: explanation
category: architecture
level: L1
version: 1.1.0
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-04
review_interval: 180
status: published
applies_to: ">=1.2.0"
related:
  - ../overview.md
---

# ADR-0001：内存存储 + 写穿数据库

## 状态

已接受（accepted）

## 背景

早期版本（TD-01）所有领域数据挂在 `globalThis` 内存对象（`__KAI_*_STORE__`），重启即失、无法多实例。生产化要求数据持久化，但不能牺牲读路径性能与“纯内存演示模式”的零配置体验。

约束条件：

- 保留无 `DATABASE_URL` 时的完整演示模式（内存运行，重启重置）；
- 读请求需要极低延迟（前端会话、KB 列表等高频读取）；
- 写入不能阻塞请求线程；
- 现有 11 个领域 store(auth / kb / chat / billing / agent / api-keys / models / notifications / security / team / admin)结构稳定，不希望大规模重写。

## 决策

采用**内存存储为读路径事实源 + 写穿（write-through）异步持久化到 PostgreSQL**：

1. **读**：一律走内存 Store（Map 查找，< 1ms）；
2. **水合（hydrate）**：首个 API 请求时把 DB 行懒加载进内存（`src/lib/db/hydrate.ts`，一次性）；
3. **写穿（persist）**：每次变更先更新内存，再异步写穿 DB（`src/lib/db/persist.ts`，失败仅记录日志、不抛出，不阻塞请求）；
4. **DB 访问**：Prisma 客户端由 `src/lib/db/prisma.ts` 懒加载单例提供，持久化统一经 `persist.ts` / `hydrate.ts` 适配，store 不直接依赖 Prisma；
5. **健康检查**：`src/lib/health/readiness.ts` 的 `checkDb()`(SELECT 1)接入就绪探针。

（更正 2026-09-05：初稿第 4/5 点描述的 `src/lib/db/repository.ts` 统一仓储层最终未被采用——store 直接通过 persist/hydrate 写穿，repository 层已移除。）

**新增持久化实体的改动契约（4 处同步）**：`store.ts`（内存形态）→ `persist.ts`（写穿函数）→ `hydrate.ts`（加载函数）→ `prisma/schema.prisma`（+ 新迁移）。

## 备选方案

| 方案 | 被否原因 |
|------|----------|
| 直接以 DB 为读路径 | 高频读场景延迟高（网络往返 + ORM 开销）；演示模式无法实现 |
| Redis 缓存 + DB | 引入强依赖；`Redis 未配置时`仍要兜底；复杂度与收益不成比例 |
| 内存 store 直接同步写 DB | 写路径阻塞请求线程；批量变更场景放大延迟 |

## 后果

**正面**

- 读路径零 DB 往返，前端体验保持内存级延迟；
- 无 DB 时演示模式原样可用，Provider 门控（`DATABASE_URL` 未设置 → client 返回 null）；
- 写路径异步化，请求线程不被持久化拖慢。

**负面 / 约束**

- 内存与 DB 存在**最终一致窗口**（写穿是异步的，崩溃可能丢失未落库变更）；
- 多实例部署时读仍落在各自实例内存（**不共享**），仅写穿保证落库。面向多实例强一致读的场景（如负载均衡部署）需要另行演进（见回滚方式）；
- 内存占用随数据量线性增长，需关注大租户场景。

**回滚方式**

- 关闭写穿：删除 `hydrate` / `persist` 接入即可回到纯内存演示模式；
- 演进路径：当需要多实例共享读时，将内存 Store 替换为 Redis 或引入分布式缓存层（保持 store 接口不变，替换实现）。

## 实测（2026-12-04）

用 `pnpm build` 的生产产物 + 隔离 schema 的真实 PostgreSQL + 真实 Redis（BullMQ）+ 单进程，
对 `GET /api/admin/monitoring` 的 `memory` 指标做了一次真实环境观测（临时脚本与数据不随仓库提交）：

| 观测项 | 结果 |
|---|---|
| 冷启动水合 | 首次 245ms、二次 85ms；载入 18 行主实体（4 users / 5 KBs / 9 docs / 0 tasks） |
| 内存 store 规模 | 26 条（4 users / 5 KBs / 10 docs / 4 teamMembers / 1 workspace / 2 notifications） |
| 进程 RSS | 213.5 MB（Next.js 基线为主，26 条记录的内存占用可忽略） |
| 读路径 DB 往返 | 0（KB 列表 6ms、详情 8–38ms、监控快照 7ms） |
| 单次跨进程回源 | ≈8.4ms（`loadDocFromDb` = 文档 + 所属 KB 两条 SQL） |

结论（决策本身不变，以下是把「后果」一节量化后的结果）：

1. **读路径确实是纯内存**，本 ADR 的核心假设成立；写穿后内存与 DB 一致（上传后
   docs 9→10、notifications 1→2）。
2. **冷启动水合曾跑两遍**：`_hydrated` 是模块级变量，`src/proxy.ts` 与 Route Handler
   编译成两个 bundle 各持一份。已把水合状态移入 `globalThis.__KAI_HYDRATE_STATE__`，
   复测 `hydrate.runs = 1`。
3. **回源成本与放大**：`GET /api/knowledge-base/[id]` 原本对每个非终态文档回源一次，
   配合前端 3s 轮询，一个卡住的文档 ≈ 每秒 0.33 次额外查询。已改为按文档退避
   （1s 起、每次翻倍、上限 10s）+ 并发在途查询复用。
4. **可见性边界（结构性的，不可修）**：回源集合只由内存已有的 id 决定，DB 侧新增的行
   （其它进程插入、手工 SQL、脚本写入）永远进不了读路径，只能靠重启触发全量水合。
   这是 [ADR-0011](adr-0011-single-replica-boundary.md) 坚持 `replicas: 1` 的直接理由之一。
5. **指标口径**：`memory.staleReads` 的 `calls` 是回源调用总数，`misses` 是其中数据库也
   查不到的次数，二者为包含关系 —— 命中数 = `calls - misses`（原字段名 `hits` 容易被
   当成命中数去算命中率，2026-12-04 改名）。

## 相关 ADR

- [ADR-0002：后台任务队列](adr-0002-background-job-queue.md)
