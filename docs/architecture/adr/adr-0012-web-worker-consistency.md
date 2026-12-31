---
title: "ADR-0012：Web↔Worker 一致性边界与删除持久化顺序"
description: 单镜像内 web 与 worker 双进程共用一份 Prisma 恢复副本；明确删除先落库、跨进程陈旧读的允许范围与回源责任
type: explanation
category: architecture
level: L1
version: 1.1.0
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-18
review_interval: 180
status: published
applies_to: ">=1.6.0"
related:
  - adr-0001-in-memory-store-write-through-db.md
  - adr-0002-background-job-queue.md
  - adr-0011-single-replica-boundary.md
  - ../current-state.md
---

# ADR-0012：Web↔Worker 一致性边界与删除持久化顺序

## 状态

已接受（accepted）

## 背景

ADR-0011 固定了「单副本」，但单镜像内仍有**两个进程**：Next API（web）与独立
`worker.mjs`（`REDIS_URL` + BullMQ 场景）。两者各自持有一份内存 store（ADR-0001
的内存读真源），DB 只是恢复副本，因此：

1. web 与 worker 之间的内存互不可见；此前只在 `doc-process` / `agent-run` /
   `webhook-deliver` handler 里按需 `loadDocFromDb` / `loadTaskFromDb` /
   `loadWebhookFromDb` 回源；
2. 删除类写操作是「先改内存、`void deleteXxxFromDb(...)` 后写穿透」。2026-12-16
   审查（P1-2）指出：DB 删除失败只记日志，重启水合后已删的 KB / 文档 / 被替换
   回答会**复活**，而它们的向量、文件、消息已消失，形成半损坏数据。

ADR-0011 的多副本条件没有覆盖这种既有的双进程情形，需要单独明确边界。

## 决策

1. **删除类写操作先落库、后改内存**（2026-12-17 起）：
   - `deleteKbFromDb` / `deleteDocFromDb` / `deleteMessageFromDb` 返回
     `Promise<boolean>`：DB 未配置、或删除命中 `P2025`（行已不存在）视为成功；
     其余失败记录错误并返回 `false`。
   - `deleteKb` / `deleteDocument` 在收到 `false` 时抛错，**不删除内存/向量/文件**；
     对应路由返回 `500 { error: "删除失败，请稍后重试" }`，客户端可幂等重试
     （`P2025` 使重试可成功）。
   - `regenerate`（`/api/chat`）先删旧 assistant 消息行，失败返回 503 且不 pop
     内存会话。
   - 删号与管理员删号：任一 KB 落库失败即中止，不删除用户行。
   - **2026-12-18 补齐其余删除路径（同一契约）**：persist 层删除函数统一返回
     `Promise<boolean>`（`false` = 失败；DB 未配置、行已不存在 `P2025` 或
     `deleteMany` 命中 0 行视为成功）；store 层删除函数改为 `async`，先 `await`
     落库，`=== false` 时抛错且**不删除内存**；路由捕获后返回 `500
     { code: "internal_error" }` 让客户端幂等重试。覆盖：
     - 会话：`deleteConversation` / `deleteConversationsOlderThan` /
       `deleteAllConversations`；
     - Agent：`deleteTask` / `deleteAllTasks`、团队成员 `removeMember` /
       `removeInvitedMemberByEmail`；
     - 凭证与配置：API Key `deleteKey`、Webhook `deleteWebhookSubscription`、
       Bot 集成 `deleteBotBinding`、模型配置 `deleteModel`、站内通知
       `deleteNotification`；
     - 账号删除全链：KB → 会话 → Agent 任务 → 安全数据（先落库再吊销 jti/删状态）
       → 计费数据 → 工作区成员关系（`removeMemberEverywhere` 先 `persistWorkspace`
       成功再改内存）→ 个人工作区（`deleteWorkspacesOwnedBy` 逐个先删库）→ 用户行
       （`deleteUser` 先 `deleteUserFromDb`）；`DELETE /api/auth/me` 与
       `DELETE /api/admin/users/[id]` 同口径，整链任一失败返回 5xx、用户行保留。
   - **仍允许 fire-and-forget 的删除**：知识图谱实体/关系（`knowledge-graph/store`，可由文档
     重建）、邀请席位预留（`invite-seats`，派生的配额账本）以及所有**非删除**的
     write-through 写穿（`persistTask` / `persistConversation` 等；`persistUser` 已于 ADR-0013 改为 DB-first）。
2. **跨进程读允许陈旧，但回源责任必须显式**：
   - 允许陈旧：web 内存里的 Agent 任务状态/文档处理状态在 worker 写入后可能滞后；
     任务终态通过 SSE `done` 帧快照传递，文档详情页通过 `refreshDocsWithBackoff`
     按退避回源，列表页在下一次刷新/重启后收敛。
   - 新功能要求：凡是「进程 A 写、进程 B 读」的路径，必须在读方提供回源点
     （`loadXxxFromDb` + 退避/去重）或通过事件总线推送，不允许假设内存共享。
   - 不承诺跨进程实时一致，也不在本 ADR 引入 outbox/补偿事务；若后续出现必须
     强一致的写路径，另立 ADR 记录方案（outbox / 共享读缓存 / DB 直读）。
3. **文件清理走存储抽象**：KB 删除经 `deleteDocFile` 逐文档删除 + `deleteKbUploads`
   清理本地目录（S3 模式跳过），业务模块不再直接操作 `.uploads`。

## 备选方案

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 继续 fire-and-forget + 定期对账修复 | 否决 | 复活窗口与半损坏状态仍存在，排障成本高 |
| 引入 outbox / 补偿队列 | 暂缓 | 需要额外表与投递器；当前删除路径统一为「先落库失败即 5xx + 客户端幂等重试」，P2025/0 行命中视为成功使重试安全，已覆盖现有删除路径 |
| 读路径改 DB 直读 | 暂缓 | 属 ADR-0001 / ADR-0011 的长期方向，超出本次整改范围 |
| 删除先落库、失败返回 5xx | **采纳** | 改动小、可验证，直接消除「重启复活」 |

## 后果

- 正面：删除与 regenerate 在 DB 故障时不再产生「重启复活」；web↔worker 的陈旧读
  边界写入 ADR，后续新功能有明确检查项。
- 负面：删除请求在 DB 慢/不可用时返回 5xx（而非表面成功）；`await` 增加一次写
  往返（删除属于低频操作）。
- 回滚：恢复 `deleteXxxFromDb` 为 void 并恢复 `void` 调用即可；无 schema 变更。
- 2026-12-18 变更面：新增/调整的删除类 `persist` 返回值为 `boolean`，受影响 store
  函数签名由同步变为 `async`（调用方需 `await`）；对应路由失败返回 500；未新增表、
  未改 Prisma schema。

## 相关

- ADR-0001（内存存储 + 写穿数据库）
- ADR-0002（后台任务队列）
- ADR-0011（单副本部署边界）
- 2026-12-16 全面审查报告 P1-1 / P1-2
