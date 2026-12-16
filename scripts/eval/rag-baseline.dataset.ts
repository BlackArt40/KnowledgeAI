// RAG quality baseline - golden set.
//
// 语料：仓库现有两份演示数据——prisma/seed-kbs.ts（与 `pnpm db:seed` 写入
// 的内容逐字一致，9 篇）与 src/lib/kb/seed-data.ts（内存 demo，4 篇有正文），
// 共 5 个有文档的知识库 / 13 篇文档。评估脚本会把它们切块后写入内存向量索引
// 与 BM25 索引，不读写数据库。
//
// 一条样本 = 一个问题 + 若干「期望证据」。证据用「文档名 + 原文片段」锚定：
//   - 文档名必须与语料完全一致；
//   - contains 必须是该文档原文里的连续片段（脚本启动时会校验它至少出现在
//     一个切片里，避免因切片边界导致评估集本身失真）。
//
// 覆盖两条链路：
//   - kb-qa：与 /api/chat 相同的 retrieve() + generate()（无 LLM 时为抽取式）；
//   - agent-retrieval：与 agent/orchestrator.ts 的 searcher 节点同构——按模板
//     章节拼 `topic + section` 检索，再取每节前 3 条作为引用。
//
// 新增样本只改这个文件即可；不要为了让指标好看而删样本或放宽 contains。

import type { TemplateId } from "../../packages/shared/src/agent/templates";

export interface EvidenceSpec {
  /** 期望命中的文档名（prisma/seed-kbs.ts 中的 name）。 */
  doc: string;
  /** 期望命中的原文片段；省略时只要求命中该文档的任意切片。 */
  contains?: string;
}

export interface QaEvalCase {
  chain: "kb-qa";
  id: string;
  query: string;
  expected: EvidenceSpec[];
}

export interface AgentEvalCase {
  chain: "agent-retrieval";
  id: string;
  topic: string;
  template: TemplateId;
  expected: EvidenceSpec[];
}

export type EvalCase = QaEvalCase | AgentEvalCase;

/** KB 问答链路：覆盖产品、API、财务、运维、更新日志 5 个知识库与两份演示语料。 */
export const KB_QA_CASES: QaEvalCase[] = [
  {
    chain: "kb-qa",
    id: "kb-01",
    query: "单个文件上传的默认大小上限是多少？",
    expected: [{ doc: "产品需求文档_v4.md", contains: "单个文件默认上限 20 MB" }],
  },
  {
    chain: "kb-qa",
    id: "kb-02",
    query: "上传后文档状态会依次经过哪些阶段？",
    expected: [{ doc: "产品需求文档_v4.md", contains: "排队中 → 解析中 → 切片中 → 向量化中 → 就绪" }],
  },
  {
    chain: "kb-qa",
    id: "kb-03",
    query: "页面内容区最大宽度和桌面端左右留白分别是多少？",
    expected: [{ doc: "交互设计规范.md", contains: "页面内容区最大宽度 1080px，桌面端左右留白 32px" }],
  },
  {
    chain: "kb-qa",
    id: "kb-04",
    query: "移动端触摸目标最小尺寸是多少？",
    expected: [{ doc: "交互设计规范.md", contains: "触摸目标最小 44×44" }],
  },
  {
    chain: "kb-qa",
    id: "kb-05",
    query: "Q4 发布计划中 12 月的性能目标是什么？",
    expected: [{ doc: "2026-Q4 发布计划.md", contains: "P95 问答首字延迟低于 1.5 秒" }],
  },
  {
    chain: "kb-qa",
    id: "kb-06",
    query: "API Key 支持哪些 scope？",
    expected: [{ doc: "认证与鉴权指南.md", contains: "agent:write：发起 Agent 任务" }],
  },
  {
    chain: "kb-qa",
    id: "kb-07",
    query: "缺少 scope 时接口返回什么状态码？",
    expected: [{ doc: "认证与鉴权指南.md", contains: "缺少 scope 时返回 403" }],
  },
  {
    chain: "kb-qa",
    id: "kb-08",
    query: "限流超限的 429 响应会带哪些字段？",
    expected: [{ doc: "认证与鉴权指南.md", contains: "Retry-After 与 dimension 字段" }],
  },
  {
    chain: "kb-qa",
    id: "kb-09",
    query: "409 状态码表示什么情况？",
    expected: [{ doc: "接口错误码约定.md", contains: "409：状态冲突" }],
  },
  {
    chain: "kb-qa",
    id: "kb-10",
    query: "2026 Q3 的订阅收入是多少？",
    expected: [{ doc: "2026-Q3 财务摘要.md", contains: "订阅收入 128.6 万元" }],
  },
  {
    chain: "kb-qa",
    id: "kb-11",
    query: "生产环境蓝绿部署后如何快速回滚？",
    expected: [{ doc: "部署与回滚.md", contains: "回滚只需把流量切回上一组容器" }],
  },
  {
    chain: "kb-qa",
    id: "kb-12",
    query: "检索结果为空时应该按什么顺序排查？",
    expected: [{ doc: "故障排查清单.md", contains: "文档是否就绪" }],
  },
  {
    chain: "kb-qa",
    id: "kb-13",
    query: "内存队列的默认上限是多少？",
    expected: [{ doc: "故障排查清单.md", contains: "内存队列上限默认 500" }],
  },
  {
    chain: "kb-qa",
    id: "kb-14",
    query: "1.4.0 版本修复了套餐显示的什么问题？",
    expected: [{ doc: "CHANGELOG_2026-10.md", contains: "付款人是专业版、队友仍显示免费版" }],
  },
  {
    chain: "kb-qa",
    id: "kb-15",
    query: "1.3.0 的服务拆分第三阶段做了什么？",
    expected: [{ doc: "CHANGELOG_2026-10.md", contains: "检索与切片支持下沉到独立 AI 服务" }],
  },
  {
    chain: "kb-qa",
    id: "kb-16",
    query: "交互设计规范里对间距基准和正文字号是怎么规定的？",
    expected: [
      { doc: "交互设计规范.md", contains: "间距采用 4px 基准" },
      { doc: "交互设计规范.md", contains: "正文 14px，行高 1.6" },
    ],
  },
  {
    chain: "kb-qa",
    id: "kb-17",
    query: "部署与回滚文档里列了哪些常见故障？",
    expected: [
      { doc: "部署与回滚.md", contains: "pgvector 扩展未安装" },
      { doc: "部署与回滚.md", contains: "队列积压告警" },
    ],
  },
  {
    chain: "kb-qa",
    id: "kb-18",
    query: "会话 Cookie 和 API Key 分别用在什么场景？",
    expected: [
      { doc: "认证与鉴权指南.md", contains: "会话 Cookie（kai-token）" },
      { doc: "认证与鉴权指南.md", contains: "API Key：服务端集成使用" },
    ],
  },
  {
    chain: "kb-qa",
    id: "kb-19",
    query: "系统如何避免在没有依据时编造答案？",
    expected: [{ doc: "产品需求文档_v4.md", contains: "检索为空时不得编造" }],
  },
  {
    chain: "kb-qa",
    id: "kb-20",
    query: "文档处理失败后需要重新上传才能重试吗？",
    expected: [{ doc: "产品需求文档_v4.md", contains: "正文已落库，无需重新上传" }],
  },
  {
    chain: "kb-qa",
    id: "kb-21",
    query: "线上新版本出问题时，如何在不重新构建的前提下恢复？",
    expected: [{ doc: "部署与回滚.md", contains: "不重新构建" }],
  },
  {
    chain: "kb-qa",
    id: "kb-22",
    query: "整库重建索引会不会逐条打满 Redis？",
    expected: [{ doc: "故障排查清单.md", contains: "不会逐条打满 Redis" }],
  },
  {
    chain: "kb-qa",
    id: "kb-23",
    query: "专业版每月多少钱？",
    expected: [{ doc: "产品需求文档_v3.pdf", contains: "专业版 49 元每月" }],
  },
  {
    chain: "kb-qa",
    id: "kb-24",
    query: "K8s 部署依赖哪些基础组件？",
    expected: [
      {
        doc: "K8s部署手册.md",
        contains: "依赖组件包括 PostgreSQL 主数据库、Redis 缓存与任务队列",
      },
    ],
  },
  {
    chain: "kb-qa",
    id: "kb-25",
    query: "接口默认每分钟限流多少次？",
    expected: [{ doc: "鉴权接口说明.md", contains: "接口默认限流为每分钟 60 次请求" }],
  },
];

/** Agent 检索链路：覆盖通用调研、技术选型、市场洞察 3 个模板。 */
export const AGENT_CASES: AgentEvalCase[] = [
  {
    chain: "agent-retrieval",
    id: "agent-01",
    topic: "KnowledgeAI 部署与回滚",
    template: "default",
    expected: [
      { doc: "部署与回滚.md", contains: "docker compose up -d" },
      { doc: "部署与回滚.md", contains: "回滚只需把流量切回上一组容器" },
    ],
  },
  {
    chain: "agent-retrieval",
    id: "agent-02",
    topic: "API Key 鉴权与限流",
    template: "tech-selection",
    expected: [
      { doc: "认证与鉴权指南.md", contains: "Authorization: Bearer kai_xxx" },
      { doc: "认证与鉴权指南.md", contains: "Retry-After 与 dimension 字段" },
    ],
  },
  {
    chain: "agent-retrieval",
    id: "agent-03",
    topic: "2026 Q3 财务表现与下季度预算",
    template: "market",
    expected: [
      { doc: "2026-Q3 财务摘要.md", contains: "订阅收入 128.6 万元" },
      { doc: "2026-Q3 财务摘要.md", contains: "研发投入 110 万元" },
    ],
  },
  {
    chain: "agent-retrieval",
    id: "agent-04",
    topic: "故障排查与队列积压",
    template: "default",
    expected: [
      { doc: "故障排查清单.md", contains: "内存队列上限默认 500" },
      { doc: "部署与回滚.md", contains: "队列积压告警" },
    ],
  },
];

export const EVAL_CASES: EvalCase[] = [...KB_QA_CASES, ...AGENT_CASES];
