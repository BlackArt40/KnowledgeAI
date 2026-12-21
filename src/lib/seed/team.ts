// Demo seed data: team members / audit trail (pure data module).
//
// No runtime imports of src modules. Team store applies this data only in
// demo mode (no DATABASE_URL); DB mode hydrates Team/TeamMember/AuditLog rows.
import type { Member, Role } from "@/lib/team/types";

const HOUR = 60;
const DAY = 24 * HOUR;

export interface MemberSeed {
  name: string;
  email: string;
  role: Role;
  status: Member["status"];
  lastActiveMinAgo: number;
  joinedDaysAgo: number;
}

// First 4 members mirror DEMO_USERS (by email) so the team page can correctly
// mark the logged-in user as "(你)". Extra members are demo data.
export const SEED_MEMBERS: MemberSeed[] = [
  { name: "张明", email: "owner@knowledgeai.dev", role: "owner", status: "active", lastActiveMinAgo: 5, joinedDaysAgo: 90 },
  { name: "李芳", email: "admin@knowledgeai.dev", role: "admin", status: "active", lastActiveMinAgo: 2 * HOUR, joinedDaysAgo: 80 },
  { name: "王浩", email: "editor@knowledgeai.dev", role: "editor", status: "active", lastActiveMinAgo: 30, joinedDaysAgo: 60 },
  { name: "赵琳", email: "viewer@knowledgeai.dev", role: "viewer", status: "active", lastActiveMinAgo: 2 * DAY, joinedDaysAgo: 30 },
  { name: "陈思雨", email: "chensiyu@knowledgeai.dev", role: "editor", status: "active", lastActiveMinAgo: 30, joinedDaysAgo: 60 },
  { name: "王浩然", email: "wanghaoran@knowledgeai.dev", role: "editor", status: "active", lastActiveMinAgo: 1 * DAY, joinedDaysAgo: 45 },
  { name: "刘洋", email: "liuyang@knowledgeai.dev", role: "viewer", status: "active", lastActiveMinAgo: 3 * DAY, joinedDaysAgo: 20 },
  { name: "张伟", email: "zhangwei@knowledgeai.dev", role: "viewer", status: "invited", lastActiveMinAgo: 6 * HOUR, joinedDaysAgo: 6 * HOUR },
];

export interface AuditSeed {
  actor: string;
  action: string;
  target: string;
  detail: string;
  ageMin: number;
}

export const SEED_AUDIT: AuditSeed[] = [
  { actor: "王同学", action: "邀请成员", target: "张伟", detail: "以 Viewer 角色邀请加入团队", ageMin: 6 * HOUR },
  { actor: "李明轩", action: "创建知识库", target: "运维手册", detail: "新建知识库并上传 5 篇文档", ageMin: 1 * DAY },
  { actor: "陈思雨", action: "上传文档", target: "产品文档", detail: "上传 产品需求文档_v3.pdf", ageMin: 2 * DAY },
  { actor: "王同学", action: "修改角色", target: "王浩然", detail: "角色由 Viewer 调整为 Editor", ageMin: 5 * DAY },
  { actor: "李明轩", action: "运行调研", target: "Agent 调研", detail: "主题：竞品定价策略分析", ageMin: 6 * DAY },
  { actor: "陈思雨", action: "删除文档", target: "API 文档", detail: "删除旧版 openapi-v1.yaml", ageMin: 7 * DAY },
  { actor: "王同学", action: "团队设置", target: "团队信息", detail: "套餐升级为专业版", ageMin: 10 * DAY },
  { actor: "王同学", action: "创建团队", target: "KnowledgeAI 团队", detail: "创建团队并完成初始化", ageMin: 90 * DAY },
];
