---
title: "ADR-0011：单副本部署边界与多副本前置条件"
description: 明确当前生产固定单副本；记录副本间不一致的来源、对象存储覆盖范围与解锁多副本必须同时满足的条件
type: explanation
category: architecture
level: L1
version: 1.0.0
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-03
review_interval: 180
status: published
applies_to: ">=1.5.0"
related:
  - adr-0001-in-memory-store-write-through-db.md
  - adr-0006-read-path-storage-evolution.md
  - adr-0007-queue-backpressure.md
  - adr-0010-single-runtime-consolidation.md
  - ../current-state.md
---

# ADR-0011：单副本部署边界与多副本前置条件

## 状态

已接受（accepted）

## 背景

ADR-0010 把生产收敛为单镜像（Vue 静态产物 + Next API + TS worker + Prisma）。此后
`k8s/deployment.yaml` 示例被删除，扩容到多副本的前置条件只剩零散记录，容易被误判为
「加个 replicas 就行」。

实际存在三条相互独立的约束：

1. **内存读真源（ADR-0001）**：KB / 文档 / 会话 / Agent 任务的读路径是进程内 store，
   DB 只是恢复副本。副本 A 的写入不会出现在副本 B 的列表里；目前只有
   `loadDocFromDb` / `loadTaskFromDb` 两处手工回源（KB 行随文档/任务一并回灌，
   独立的 `loadKbFromDb` 因无调用方已于 2026-12-04 删除）。
2. **文件存储**：上传侧已有 S3 抽象（直传 + 分片 multipart），但处理侧曾只读本地
   `.uploads`——S3 模式下文档能上传、解析却拿不到内容。本次已把读取统一到存储抽象
   （`readUploadedFile` → `readFile(docStorageKey(...))`，本地模式回退 `.uploads`）。
3. **队列与鉴权**：鉴权态已在 ADR-0006 共享化（apiKey 回源、jti Redis 镜像），
   队列有 Redis/BullMQ 后端（ADR-0002/0007）；这两项已具备多副本基础，但不是全部。

## 决策

1. **当前显式单副本**：生产固定 `replicas: 1`。这是有意的边界，不是临时妥协；
   没有容量压力前不引入多副本复杂度。
2. **文件读写统一走存储抽象**：处理阶段不再假设本地卷存在（本次修复），
   使对象存储成为可选的单一事实源。
3. **多副本解锁条件**（必须同时满足，缺一不可）：
   - 业务读路径跨副本一致：要么把读路径改为 DB/缓存直读，要么引入粘性会话 +
     明确的失效/广播策略；
   - 对象存储覆盖 **上传 → 解析 → 下载/预览 → 删除/清理** 全链路（含分片临时态）；
   - 队列使用共享后端（Redis/BullMQ）且 worker 与 web 分离；
   - 两副本端到端验收：登录、上传解析、检索问答、SSE、Webhook 投递各一条。
4. **验收方式**：满足上述条件后新增 ADR 取代本篇，而不是直接改 `replicas`。

## 备选方案

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| RWX 卷承载 `.uploads` | 否决 | 只解决文件共享，内存读真源的不一致仍在；运维依赖更重 |
| 立即做对象存储 + 多副本 | 暂缓 | 需要先改造读路径（ADR-0001），当前无容量需求 |
| 保持单副本并写死边界 | **采纳** | 成本最低，且把「什么时候可以扩」变成可验收的条件 |

## 后果

- 正面：部署形态与代码假设一致；扩容条件可验收，不再依赖口口相传；
  S3 模式的解析链路被修好（原本是静默失效）。
- 负面：单副本仍是可用性单点；垂直扩容有上限。
- 回滚：本篇只固化现状与前置条件，不改变运行时行为，回滚即删除本篇并恢复索引。

## 相关

- ADR-0001（内存读真源）
- ADR-0006（鉴权态共享化）
- ADR-0007（队列背压）
- ADR-0010（单一运行时）
- GitHub issue #161
