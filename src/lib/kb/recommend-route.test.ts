import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUser } from "@/lib/auth/guard";

// 原 test-chat-enhance.ts 中「相关问题推荐知识库」路由缺口迁入：
// GET /api/knowledge-base/recommend 的评分/排序、excludeKbId、未认证拒绝。
const { session } = vi.hoisted(() => ({
  session: { user: null as RequestUser | null },
}));

vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: async () => session.user,
}));

import { GET } from "@/app/api/knowledge-base/recommend/route";
import { createKb } from "@/lib/kb/store";
import { createEmptyKbStore } from "@/lib/db/store-factories";
import { DEFAULT_WORKSPACE_ID } from "@/lib/workspace/store";

function requestUser(): RequestUser {
  return {
    id: "usr_recommend",
    email: "recommend@example.com",
    name: "Recommender",
    role: "owner",
    platformRole: "owner",
    workspaceId: DEFAULT_WORKSPACE_ID,
  };
}

async function recommend(params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString();
  const res = await GET(new Request(`http://localhost/api/knowledge-base/recommend?${qs}`));
  return { status: res.status, body: await res.json() };
}

describe("GET /api/knowledge-base/recommend", () => {
  beforeEach(() => {
    (globalThis as unknown as { __KAI_KB_STORE__?: unknown }).__KAI_KB_STORE__ = {
      ...createEmptyKbStore(),
      seeded: true,
    };
    session.user = null;
  });

  it("未登录返回 401", async () => {
    const { status } = await recommend({ q: "向量检索" });
    expect(status).toBe(401);
  });

  it("按名称包含加权排序并排除当前 KB 与无关 KB，空 q 返回空列表", async () => {
    session.user = requestUser();
    const strong = createKb({ name: "向量检索实战指南", desc: "" }, "usr_recommend", DEFAULT_WORKSPACE_ID);
    const weak = createKb({ name: "检索增强笔记", desc: "向量数据库原理" }, "usr_recommend", DEFAULT_WORKSPACE_ID);
    createKb({ name: "财务报表模板", desc: "季度预算" }, "usr_recommend", DEFAULT_WORKSPACE_ID);

    const { status, body } = await recommend({ q: "向量检索", excludeKbId: strong.id });
    expect(status).toBe(200);
    const ids = body.recommendations.map((r: { id: string }) => r.id);
    expect(ids).not.toContain(strong.id);
    expect(ids).toContain(weak.id);

    const top = recommend({ q: "向量检索" });
    expect((await top).body.recommendations[0].id).toBe(strong.id);

    const empty = await recommend({ q: "   " });
    expect(empty.body.recommendations).toEqual([]);
  });
});
