// Demo seed data for the default workspace.
//
// 只放数据，不放副作用：indexDocument / startProcessing 依赖 store 的运行时
// 状态（repo、队列、向量索引），由 store.ts 在写入 Map 之后触发。

import type { DocStatus } from "@/lib/kb/types";

export interface SeedKb {
  /** Deterministic seed id (shared with prisma/seed.ts + explicit team kbAccess). */
  id: string;
  name: string;
  desc: string;
  initial: string;
}

export interface SeedDoc {
  kbName: string;
  name: string;
  size: number;
  status: DocStatus;
  ageMin: number;
  content?: string;
}

export const SEED_KBS: SeedKb[] = [
  { id: "kb_seed1", name: "产品文档", desc: "产品需求、设计稿与迭代记录", initial: "产" },
  { id: "kb_seed2", name: "API 文档", desc: "OpenAPI 规范与接口说明", initial: "A" },
  { id: "kb_seed3", name: "财务报告", desc: "季度财报与预算明细", initial: "财" },
  { id: "kb_seed4", name: "运维手册", desc: "部署、监控与故障排查", initial: "运" },
  { id: "kb_seed5", name: "更新日志", desc: "版本发布与变更记录", initial: "更" },
  { id: "kb_seed6", name: "HR 政策", desc: "员工手册与制度文件", initial: "H" },
];

export const SEED_DOCS: SeedDoc[] = [
  {
    kbName: "产品文档",
    name: "产品需求文档_v3.pdf",
    size: 842000,
    status: "ready",
    ageMin: 120,
    content:
      "KnowledgeAI 是一款 AI 知识助手 SaaS。核心流程为：上传文档，AI 自动构建知识库，团队基于知识库进行智能问答，并由多 Agent 协作自动生成调研报告。" +
      "产品定位为面向中小团队的企业级知识平台，强调数据隔离与 GDPR 合规。免费版每月 100 次问答，专业版 49 元每月提供无限问答与 Agent 调研，企业版支持私有部署。" +
      "智能问答基于 RAG 流程，回答附带可溯源的引用片段，点击可跳转原文。系统支持流式输出，毫秒级响应。",
  },
  {
    kbName: "产品文档",
    name: "迭代路线图.docx",
    size: 156000,
    status: "ready",
    ageMin: 240,
    content:
      "第 1-2 周完成落地页与登录注册。第 3-4 周完成知识库管理与文档向量化。第 5-6 周实现智能问答 RAG 核心功能，包括流式输出与引用溯源。" +
      "第 7-8 周实现 Agent 调研与任务队列。Agent 调研由搜索 Agent、分析 Agent、写作 Agent 协作完成，可输出报告、PPT 大纲或思维导图。",
  },
  {
    kbName: "API 文档",
    name: "鉴权接口说明.md",
    size: 21000,
    status: "ready",
    ageMin: 1500,
    content:
      "KnowledgeAI API 使用 Bearer Token 鉴权。在设置页创建 API 密钥后，将密钥放入 Authorization 请求头。" +
      "接口默认限流为每分钟 60 次请求，专业版提升至 300 次。超过限流返回 429 状态码。" +
      "问答接口 POST /api/chat 接收 knowledge_base_id 与 query，返回流式响应（SSE）。回答中的引用通过 citations 字段返回，包含文档名与片段。",
  },
  {
    kbName: "运维手册",
    name: "K8s部署手册.md",
    size: 64000,
    status: "ready",
    ageMin: 10080,
    content:
      "KnowledgeAI 通过 Docker 镜像部署，生产环境使用 Kubernetes 编排。前端 Next.js 部署于 Vercel 或自建节点，后端服务运行于 K8s 集群。" +
      "依赖组件包括 PostgreSQL 主数据库、Redis 缓存与任务队列、pgvector 向量数据库、对象存储用于文档存储。" +
      "部署步骤：1. 构建镜像并推送至镜像仓库；2. 通过 Helm chart 部署至 K8s；3. 配置 Ingress 与 TLS；4. 执行数据库迁移；5. 健康检查通过后接入流量。",
  },
  { kbName: "产品文档", name: "交互设计稿说明.md", size: 38000, status: "ready", ageMin: 180 },
  { kbName: "API 文档", name: "openapi.yaml", size: 92000, status: "ready", ageMin: 1440 },
  { kbName: "财务报告", name: "2026Q1财报.pdf", size: 1230000, status: "vectorizing", ageMin: 4320 },
  { kbName: "更新日志", name: "CHANGELOG.md", size: 47000, status: "parsing", ageMin: 10080 },
];

/**
 * P2-1: explicit per-KB shared access for the seed data, keyed by the
 * deterministic seed KB ids (no Chinese KB-name matching at runtime).
 * kb_seed3 = 财务报告 (private), kb_seed4 = 运维手册 (edit), kb_seed6 = HR 政策 (private).
 */
export const SEED_KB_ACCESS = {
  kb_seed3: "private",
  kb_seed4: "edit",
  kb_seed6: "private",
} as const;
