// Demo seed data: per-user demo inbox notifications (demo mode only).
import type { Notification } from "@/lib/notifications/types";

export function demoNotifications(now: number): Array<Omit<Notification, "id" | "read">> {
  const min = 60 * 1000;
  const hr = 60 * min;
  const day = 24 * hr;
  return [
    {
      type: "kbReady",
      title: "知识库「产品文档」处理完成",
      body: "3 篇文档已成功向量化，共生成 518 个文本块，可以开始问答了。",
      createdAt: now - 5 * min,
      link: "/knowledge-base",
    },
    {
      type: "agentDone",
      title: "Agent 调研报告已完成",
      body: "「2026 AI 就业市场调研」报告已生成，耗时 2 分 14 秒。",
      createdAt: now - 2 * hr,
      link: "/agent",
    },
    {
      type: "securityAlert",
      title: "检测到新设备登录",
      body: "您的账号在 Chrome / macOS 上登录，IP: 117.136.x.x。如非本人操作请立即修改密码。",
      createdAt: now - 5 * hr,
      link: "/settings",
    },
    {
      type: "emailDigest",
      title: "每周用量摘要",
      body: "上周共进行 128 次问答、3 次 Agent 调研、上传 12 篇文档。",
      createdAt: now - 2 * day,
      link: "/usage",
    },
  ];
}
