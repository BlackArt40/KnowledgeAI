# 启动水合与内存索引容量基准（1k / 10k / 100k 切片）

> 生成时间：2026-12-31T08:52:40.832Z · 基准脚本：`scripts/performance/hydrate-bench.ts`（实测数据，非估算值）
> Git 基线：`947de62febb637301cefd95e393960abecebf403` · Node `v24.20.0`

## 1. 测试机与容器规格（实测读取）

| 项 | 值 |
| --- | --- |
| 宿主机 OS | Darwin 23.6.0 (darwin) |
| CPU | Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz（12 逻辑核，架构 x64） |
| 宿主机物理内存 | 16.00 GiB（17179869184 B） |
| Docker Desktop VM | 12 vCPU / 7.75 GiB（8321814528 B） |
| Node 版本 | v24.20.0（`--expose-gc --import tsx`） |
| 默认堆上限（v8 heap_size_limit） | 4.19 GiB（4496293888 B） |
| 向量 / Embedding | `VECTOR_STORE=memory`、无 `OPENAI_API_KEY` → 本地 2048 维 hash embedding（非 pgvector） |

## 2. 基准方法

- 独立一次性容器 `pgvector/pgvector:pg16`（`kai-bench-hydrate-<ts>`，随机高端口、随机密码，执行 `prisma migrate deploy` 应用全部仓库迁移），结束后 `docker rm -f` 强制清理并用 `docker ps -a` 验证。
- 每个规模先在一个 seed 子进程里灌入精确目标切片数（每篇文档生成后用生产 `chunkText(content, 850, 85).length` 逐篇校验相等，`chunkSize=850` / `chunkOverlap=85`，20 个 KB，`status=ready`），并配套用户、`UserSecurity`、`TeamMember`、`Workspace` / `WorkspaceMember`、`Conversation`（1200 行，验证 500 条内存上限）+ `Message`（4800 行）、邀请预约等行，用来真实触发分页与 N+1 场景。
- **每个规模单独起全新冷进程测量**：`global.gc()` 后记录基线 RSS/heapUsed，`await hydrateFromDb()` 计时冷启动水合 + 本地 BM25 + 2048 维向量索引全量重建；结束后再次 GC 并读取 RSS / `maxRSS`。
- 检索延迟：每个规模用确定性查询词（`benchtopic<0..11> retrieval vector index`，含正文中真实存在的主题 token），先对全部 20 个 KB 做 40 次 warmup，再串行计时 **100 次**生产 `retrieve(kbId, q, 5)`（混合检索 + 内存暴力余弦向量召回）与 **100 次** `searchBM25(kbId, q, 5)`，全部 100/100 非空（非空断言写进子进程，失败即退出非零）。
- 索引完整性断言：BM25 索引切片总数、内存向量库切片总数、DB `doc.chunks` 列之和、水合后索引计数四者全部等于目标切片数（1k / 10k / 100k 精确相等）。

## 3. 冷启动水合实测结果（全新进程，本地 hash 向量 + BM25 全量重建）

| 目标切片 | 文档数（均长） | 用户数 | 冷启动水合耗时 (ms) | 水合前 RSS (MiB) | 水合后 RSS (MiB) | GC 后 RSS (MiB) | RSS 增量 (MiB) | 峰值 maxRSS (MiB) | heapUsed 增量 (MiB) | MiB/千切片 | KiB/切片 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 83（9.1 KiB） | 51 | **1013.4** | 169.7 | 304.7 | 304.6 | 135.0 | 304.8 | 33.4 | 135.04 | 138.28 |
| 10,000 | 833（9.1 KiB） | 201 | **2548.0** | 161.7 | 406.9 | 407.2 | 245.2 | 407.2 | 63.1 | 24.52 | 25.11 |
| 100,000 | 8,333（9 KiB） | 2001 | **18975.6** | 154.4 | 923.2 | 924.0 | 768.7 | 929.3 | 420.1 | 7.69 | 7.87 |

水合内部计数（`getHydrationSnapshot().counts`）与检索索引核验：

| 目标切片 | 水合加载 docs / users / convs(内存) / teamMembers / wsMembers | 重建索引 docs / chunks | BM25 实测切片 | 内存向量实测切片 |
| ---: | --- | --- | ---: | ---: |
| 1,000 | 83 / 51 / 500 / 50 / 55 | 83 / 1000 | 1000 | 1000 |
| 10,000 | 833 / 201 / 500 / 200 / 205 | 833 / 10000 | 10000 | 10000 |
| 100,000 | 8333 / 2001 / 500 / 1000 / 2005 | 8333 / 100000 | 100000 | 100000 |

## 4. 检索延迟实测（内存混合检索 vs 纯 BM25）

串行 100 次计时（单位 ms），`retrieve` 走生产混合链路（本地 hash 向量余弦 + BM25 RRF 融合）；当前 `MemoryVectorStore` 为**暴力遍历该 KB 全部向量**（20 KB 均分切片），因此 `retrieve` 延迟随单 KB 切片数近似线性增长。

| 目标切片（每 KB 均分约） | 检索路径 | p50 | p95 | p99 | mean | max | 非空率 | 平均返回条数 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000（~50/KB） | retrieve（混合） | 1.07 | 1.44 | 1.55 | 1.1 | 1.87 | 100% | 5 |
| 1,000（~50/KB） | searchBM25（关键词） | 0.09 | 0.15 | 0.18 | 0.1 | 0.25 | 100% | 5 |
| 10,000（~500/KB） | retrieve（混合） | 2.76 | 3.06 | 3.22 | 2.71 | 3.23 | 100% | 5 |
| 10,000（~500/KB） | searchBM25（关键词） | 0.78 | 0.87 | 1.17 | 0.76 | 1.23 | 100% | 5 |
| 100,000（~5,000/KB） | retrieve（混合） | 29.98 | 32.06 | 36.27 | 30.18 | 37.37 | 100% | 5 |
| 100,000（~5,000/KB） | searchBM25（关键词） | 10.02 | 12.67 | 13.66 | 10.4 | 14.85 | 100% | 5 |

## 5. 与 ADR-0001 历史数据对比

ADR-0001（`docs/architecture/adr/adr-0001-in-memory-store-write-through-db.md`）当时记录：
- **18 行**数据下首次水合 **245 ms**、第二次 **85 ms**、进程 RSS **213.5 MB**。
- 该数字量测的是极小数据集下 ORM 往返 + 存储填充，**不含**十万级正文的切片、BM25 分词入库和 2048 维向量计算；且 245ms 为冷态、85ms 为同进程第二次执行。

本次基准是在「每个规模全新冷进程 + 全量索引重建 + 真实 1200 会话 / 4800 消息 / 分页团队数据」条件下测量，水合本身与索引重建一起计入墙钟时间，因此绝对毫秒数不能与 245ms 直接等同比较；可比结论是：
- 从 1,000 切片（1013 ms）放大到 100,000 切片（18976 ms），切片量扩大 100 倍，冷启动水合 + 索引墙钟约扩大 18.7 倍，说明新增 keyset 分页、共享 user 快照与批量/并发索引重建消除了随数据量爆炸的 N+1 查询（尤其 `hydrateTeam` 逐成员 `findUnique` 与 `hydrateConversations` 逐会话查消息已消除）。
- ADR-0001 的 85ms「第二次水合」在当前实现下对应单飞 + `ready` 短路（`status === 'ready'` 直接 resolve，0 次 DB 查询），而不是重新拉取 18 行数据。

## 6. 内存外推（100 万切片投影，明确假设）

以下投影**仅按实测边际 RSS 做线性外推**，假设：文档均长与本次相同（约 10 KB 正文 / 12 切片）、KB 数与 settings 分布相同、向量库仍用 `memory` 后端（每切片存 2048 维 Float32Array ≈ 8 KiB 原始向量 + JS 对象/MiniSearch 倒排开销）。

| 外推项 | 数值 |
| --- | ---: |
| 100,000 切片 GC 后 RSS 边际（`afterGc.rss - before.rss`） | 769.6 MiB（8070 B/切片 ≈ 7.88 KiB/切片） |
| 100,000 切片 GC 后 heapUsed 边际 | 405.1 MiB |
| 1,000,000 切片边际 RAM 线性外推（仅索引+正文增量） | **7.52 GiB** |
| 1,000,000 切片加本进程基线 RSS（~170 MiB）后的总 RSS 估算 | **7.68 GiB** |
| 对照：默认 V8 堆上限（约 4.19 GiB）vs 外推 GC 后 heapUsed 增量 3.96 GiB（占 94%） | **外推 heap 已逼近/超出默认 V8 堆上限，1M 内存模式必须调大 `--max-old-space-size` 或改用外部向量库（pgvector）** |

**重要边界**：内存外推只针对「装得下」；`MemoryVectorStore` 暴力余弦扫描在 1M 切片（单 KB 5 万向量）下，混合 `retrieve` 的延迟会继续线性上升（参考上表 10k→100k 的 `retrieve` p95 增长），生产 1M 切片应使用 `VECTOR_STORE=pgvector` 或专用向量索引，而非内存暴力检索。

## 7. 月度基础设施成本粗算（显式单价假设，非实时云报价）

单价假设（按公开按需实例常见档位取整估算，月按 730 小时计；实际采购价随云厂商/区域/折扣变化）：
- 应用节点假设：`r6i.xlarge` 级（4 vCPU / 32 GiB）按需 ≈ **$0.252/h → $184/月**；`r6i.2xlarge` 级（8 vCPU / 64 GiB）按需 ≈ **$0.504/h → $368/月**。
- PostgreSQL 节点假设：`db.m6g.large` 级（2 vCPU / 8 GiB）按需 ≈ **$0.172/h → $126/月**，另加 gp3 100 GiB 存储 ≈ **$11.5/月**（合计 **$137.5/月**）。
- 单副本部署（ADR-0011 / deploy.sh）需 1 个应用实例；若按内存余量 ≥ 1.5× 配置应用容器内存：
  - 10 万切片规模：实测水合后 RSS ~0.90 GiB，单机 32 GiB 应用节点（$184/月）+ PG（$137.5/月）≈ **$321.5/月**（不含 LB / 带宽 / Redis，demo 内嵌队列可不另开 Redis）。
  - 100 万切片线性外推 RSS ~7.7 GiB：1.5× 余量需 ~11.5 GiB → 单台 32 GiB（`r6i.xlarge`，$184/月） 可覆盖 RSS（前提是同步调大 Node `--max-old-space-size` 突破默认 4.2 GiB 堆上限），再加 PG（建议升 16 GiB 档，假设约 $250/月含存储）≈ **$434/月**；但内存暴力向量检索延迟成为主瓶颈，生产 1M 切片更应把预算投在 pgvector / 向量服务上。

## 8. 运行与部署含义（P1-2 行为变化）

- 启动预热移到后台（`instrumentation-node.ts` 非 build / 非 vitest 且 Node runtime 时触发，demo 无 `DATABASE_URL` 时零开销立即跳过）；`proxy.ts` 不再阻塞等待水合，DB 模式未 `ready` 时业务请求快速返回 503 + `Retry-After`（健康探针 `/api/health`、`/api/health/ready`、`/api/health/db` 直通，限流豁免路径同样不绕过就绪门）。
- `/api/health/ready` 在水合 `ready` 前返回 503（`status: "degraded"`），`ready` 后返回 200（`status: "ok"`），与 `scripts/deploy/deploy.sh` 的就绪探针契约完全兼容。
- `deploy.sh` 默认 `KAI_READINESS_TIMEOUT=120`（秒，每 3s 轮询）：上表 100k 切片冷启动水合 + 全量索引重建实测仅 **1013ms@ 1k、2548ms@ 10k、18976ms@ 100k**，在 120s 预算内余量很大；但若百万级切片 + pgvector 远端 embedding 重建变慢，需要同步调高 `KAI_READINESS_TIMEOUT`，否则部署脚本会在水合完成前超时回滚。
- 失败安全：任一分片或索引任务失败会置 `failed`、记录指标与不含密钥的错误日志、等待在途任务结束后清空全部部分内存 store 与 RAG 索引，并在 `HYDRATE_RETRY_BACKOFF_MS`（默认 10s）退避后才允许后台重试，绝不对外暴露半水合数据。
- 本次基准容器清理核验：`cleanupVerifiedNoLeftoverContainers=true`（过滤名 `kai-bench-hydrate` 残留列表：[]）。
