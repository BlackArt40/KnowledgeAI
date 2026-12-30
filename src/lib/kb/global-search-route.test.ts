import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUser } from "@/lib/auth/guard";

// 原 scripts/smoke/test-global-search.ts 退役后迁入的核心验收：
// /api/search 的多实体检索、文档级可见性（private 不对他人泄露）、跨租户隔离与设置项角色过滤。
const { session } = vi.hoisted(() => ({
  session: { user: null as RequestUser | null },
}));

vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: async () => session.user,
}));

import { GET } from "@/app/api/search/route";
import { createKb, addDocument, setDocumentAccess } from "@/lib/kb/store";
import { createEmptyKbStore } from "@/lib/db/store-factories";
import { DEFAULT_WORKSPACE_ID } from "@/lib/workspace/store";

const TOKEN = "quantumleap";

function requestUser(overrides: Partial<RequestUser> = {}): RequestUser {
  return {
    id: "usr_search_owner",
    email: "owner-search@example.com",
    name: "Owner",
    role: "owner",
    platformRole: "owner",
    workspaceId: DEFAULT_WORKSPACE_ID,
    ...overrides,
  };
}

async function search(q: string) {
  const res = await GET(new Request(`http://localhost/api/search?q=${encodeURIComponent(q)}`));
  return { status: res.status, body: await res.json() };
}

describe("GET /api/search", () => {
  beforeEach(() => {
    (globalThis as unknown as { __KAI_KB_STORE__?: unknown }).__KAI_KB_STORE__ = {
      ...createEmptyKbStore(),
      seeded: true,
    };
    session.user = null;
  });

  it("未登录返回 401", async () => {
    const { status } = await search(TOKEN);
    expect(status).toBe(401);
  });

  it("空关键词返回空结果分组而不报错", async () => {
    session.user = requestUser();
    const { status, body } = await search("");
    expect(status).toBe(200);
    expect(body.results.kbs).toEqual([]);
    expect(body.results.docs).toEqual([]);
    expect(body.results.settings).toEqual([]);
  });

  it("同工作区成员搜不到他人私有文档，跨工作区用户看不到该 KB 与文档", async () => {
    const kb = createKb({ name: `${TOKEN} 平台手册`, desc: "" }, "usr_search_owner", DEFAULT_WORKSPACE_ID);
    addDocument({ kbId: kb.id, name: `${TOKEN}-public.md`, size: 10, skipEnqueue: true });
    const priv = addDocument({ kbId: kb.id, name: `${TOKEN}-secret.md`, size: 10, skipEnqueue: true });
    setDocumentAccess(priv.id, "private");

    // Owner 能看到公开与私有文档。
    session.user = requestUser();
    const ownerRes = await search(TOKEN);
    expect(ownerRes.body.results.docs.map((d: { name: string }) => d.name)).toEqual(
      expect.arrayContaining([`${TOKEN}-public.md`, `${TOKEN}-secret.md`])
    );
    expect(ownerRes.body.results.kbs.map((k: { id: string }) => k.id)).toContain(kb.id);

    // 同工作区非 owner 成员：共享 KB 可搜到，但 private 文档不可见。
    session.user = requestUser({ id: "usr_member", role: "editor" });
    const memberRes = await search(TOKEN);
    const memberDocNames = memberRes.body.results.docs.map((d: { name: string }) => d.name);
    expect(memberDocNames).toContain(`${TOKEN}-public.md`);
    expect(memberDocNames).not.toContain(`${TOKEN}-secret.md`);

    // 其它工作区用户：KB 与文档都不可见。
    session.user = requestUser({ id: "usr_outsider", role: "owner", workspaceId: "ws_other_tenant" });
    const outsiderRes = await search(TOKEN);
    expect(outsiderRes.body.results.kbs.map((k: { id: string }) => k.id)).not.toContain(kb.id);
    expect(outsiderRes.body.results.docs).toEqual([]);
  });

  it("settings 结果按角色过滤（管理后台看 platformRole，用量看 workspace role）", async () => {
    session.user = requestUser({ role: "viewer", platformRole: "viewer" });
    const viewerAdmin = await search("管理后台");
    const viewerUsage = await search("用量统计");
    expect(viewerAdmin.body.results.settings.map((s: { id: string }) => s.id)).not.toContain("page-admin");
    expect(viewerUsage.body.results.settings.map((s: { id: string }) => s.id)).not.toContain("page-usage");

    session.user = requestUser({ role: "admin", platformRole: "admin" });
    const adminRes = await search("管理后台");
    expect(adminRes.body.results.settings.map((s: { id: string }) => s.id)).toContain("page-admin");

    // Global platform admin in a workspace where they are only viewer still sees admin page.
    session.user = requestUser({ role: "viewer", platformRole: "owner" });
    expect((await search("管理后台")).body.results.settings.map((s: { id: string }) => s.id)).toContain("page-admin");

    // Workspace owner whose platform role is editor does NOT see admin page.
    session.user = requestUser({ role: "owner", platformRole: "editor" });
    expect((await search("管理后台")).body.results.settings.map((s: { id: string }) => s.id)).not.toContain("page-admin");
  });
});
