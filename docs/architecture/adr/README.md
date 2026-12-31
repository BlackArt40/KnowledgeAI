---
title: 架构决策记录（ADR）索引
description: docs/architecture/adr/ 全部 ADR 的索引与编号规则，含 ADR-0004/0005 断档说明
type: reference
category: architecture
level: L1
version: 1.0.0
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-31
review_interval: 180
status: published
applies_to: ">=1.2.0"
---

# 架构决策记录（ADR）索引

本目录收录 KnowledgeAI 的全部架构决策记录。结构可参照仓库内既有 [ADR-0001](adr-0001-in-memory-store-write-through-db.md)，
正文包含：frontmatter（title / description / type / category / level / version / authors / owner / reviewed_at / review_interval / status / related）、
`# ADR-XXXX：标题`、`## 状态`（accepted / superseded 等）、`## 背景`、`## 决策`、`## 备选方案`、`## 后果`、`## 相关 ADR`。

## 索引

| 编号 | 标题 | 决策状态 |
| --- | --- | --- |
| [ADR-0001](adr-0001-in-memory-store-write-through-db.md) | 内存存储 + 写穿数据库 | accepted |
| [ADR-0002](adr-0002-background-job-queue.md) | 后台任务队列 | accepted |
| [ADR-0003](adr-0003-multi-tenant-isolation.md) | 多租户隔离契约 | accepted |
| [ADR-0006](adr-0006-read-path-storage-evolution.md) | 读路径存储演进（鉴权态共享化） | accepted |
| [ADR-0007](adr-0007-queue-backpressure.md) | 队列背压 | accepted |
| [ADR-0008](adr-0008-ai-service-framework.md) | AI 服务框架选型（FastAPI / 裸写 RAG / LangGraph / arq） | superseded |
| [ADR-0009](adr-0009-business-service-language.md) | 业务服务语言选型（Java 17 + Spring Boot 3） | superseded |
| [ADR-0010](adr-0010-single-runtime-consolidation.md) | 单一运行时（Vue + Next API + TS worker + Prisma） | accepted |
| [ADR-0011](adr-0011-single-replica-boundary.md) | 单副本部署边界与多副本前置条件 | accepted |
| [ADR-0012](adr-0012-web-worker-consistency.md) | Web↔Worker 一致性边界与删除持久化顺序 | accepted |
| [ADR-0013](adr-0013-user-identity-db-first-occ.md) | 用户身份写入 DB-first、乐观并发控制与 RPO 边界 | accepted |

## 编号规则

- 编号 `ADR-XXXX` 顺序递增，**永不复用**：即使某篇 ADR 被废弃或取代，其编号也只标注 `superseded`，新决策不得占用旧号。
- 新增 ADR 参照上述结构或复制既有 ADR（本地工作文档目录另有 `docs/standards/templates/adr.md` 模板，属本地工作文档、不随仓库分发）到本目录，命名 `adr-00XX-<kebab-case>.md`，并同步登记到上表。
- 被取代的 ADR 在正文"状态"章节注明取代它的编号，索引表保留原行。

## 仓库收录范围

本仓库收录的架构文档位于 `docs/architecture/`：ADR、`current-state.md`、`engineering-guide.md`、`rag-engine.md`、`agent-orchestration.md`。`overview.md`、`ops/` 等页面属于本地工作文档、不随仓库分发，因此入库文档正文只保留指向仓库内真实文件的相对链接。

## 编号断档说明

**ADR-0004 与 ADR-0005 自始未使用**（经 git 全历史检索确认，从未存在过对应文件或草稿）。这两个编号视为历史断档，**保留空缺、不予补发**，后续新 ADR 从 **ADR-0014** 顺延。
