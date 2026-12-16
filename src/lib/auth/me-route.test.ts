import { beforeEach, describe, expect, it } from "vitest";
import { DELETE, GET, PATCH } from "@/app/api/auth/me/route";
import { createToken, isJtiRevoked } from "@/lib/auth/session";
import { setUserStatus } from "@/lib/auth/store";
import { listAudit, verifyAuditChain } from "@/lib/security/audit";
import { createWorkspace, getWorkspace } from "@/lib/workspace/store";
import type { Role } from "@/lib/roles";

// 撤销名单挂在 globalThis 上，文件内用例之间要清干净（否则一条 revoked jti
// 会让后面的用例误判）。
beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_REVOKED_JTI__;
});

const OWNER = {
  id: "usr_owner",
  email: "owner@knowledgeai.dev",
  name: "张明（Owner）",
  role: "owner" as Role,
};

async function cookieFor(user: typeof OWNER, workspaceId?: string): Promise<string> {
  const token = await createToken(user, 60);
  return [`kai-token=${token}`, workspaceId ? `kai-workspace=${workspaceId}` : ""]
    .filter(Boolean)
    .join("; ");
}

function meRequest(cookie: string): Request {
  return new Request("http://localhost/api/auth/me", { headers: { cookie } });
}

describe("GET /api/auth/me", () => {
  it("returns 401 when the request has no valid session", async () => {
    const res = await GET(new Request("http://localhost/api/auth/me"));

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ user: null });
  });

  it("返回工作区生效套餐（种子 owner 落在 ws_default，套餐 pro）", async () => {
    const res = await GET(meRequest(await cookieFor(OWNER)));
    const body = (await res.json()) as { user: { plan: string } };

    expect(res.status).toBe(200);
    expect(getWorkspace("ws_default")?.plan).toBe("pro");
    expect(body.user.plan).toBe("pro");
  });

  it("按 kai-workspace cookie 解析当前租户的套餐", async () => {
    const ws = createWorkspace({
      name: "单测工作区",
      ownerId: OWNER.id,
      ownerEmail: OWNER.email,
      ownerName: OWNER.name,
      memberEmails: [],
    });
    expect(ws.plan).toBe("free");

    const res = await GET(meRequest(await cookieFor(OWNER, ws.id)));
    const body = (await res.json()) as { user: { plan: string } };

    expect(body.user.plan).toBe("free");
  });
});

describe("DELETE /api/auth/me（自助删号）", () => {
  it("写审计链（account.delete）且链完整", async () => {
    // editor 不是 owner，允许自助删号；owner 会被 403（团队不能失去所有者）
    const target = {
      id: "usr_editor",
      email: "editor@knowledgeai.dev",
      name: "王浩（Editor）",
      role: "editor" as Role,
    };
    const cookie = `kai-token=${await createToken(target, 60)}`;

    const res = await DELETE(new Request("http://localhost/api/auth/me", { method: "DELETE", headers: { cookie } }));
    expect(res.status).toBe(200);

    const { audit } = listAudit({ action: "account.delete" });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorId: target.id,
      actor: target.name,
      action: "account.delete",
      target: target.email,
    });
    // 哈希链仍然可校验（没有把链写坏）
    expect(verifyAuditChain().valid).toBe(true);
  });

  it("Owner 自助删号 403（团队不能失去所有者），且不产生审计记录", async () => {
    const before = listAudit({ action: "account.delete" }).total;
    const res = await DELETE(
      new Request("http://localhost/api/auth/me", {
        method: "DELETE",
        headers: { cookie: `kai-token=${await createToken(OWNER, 60)}` },
      })
    );
    expect(res.status).toBe(403);
    expect(listAudit({ action: "account.delete" }).total).toBe(before);
  });
});

describe("封禁状态与 token 轮换（第 0 批止血）", () => {
  const VIEWER = {
    id: "usr_viewer",
    email: "viewer@knowledgeai.dev",
    name: "赵琳（Viewer）",
    role: "viewer" as Role,
  };

  it("封禁账号的旧 token 立即失效：GET 与 PATCH 都是 401", async () => {
    const cookie = `kai-token=${await createToken(VIEWER, 60)}`;
    await setUserStatus(VIEWER.id, "banned");
    try {
      expect((await GET(meRequest(cookie))).status).toBe(401);

      const patched = await PATCH(
        new Request("http://localhost/api/auth/me", {
          method: "PATCH",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ name: "封禁后改名" }),
        })
      );
      expect(patched.status).toBe(401);
    } finally {
      // 别把封禁状态留给后续用例
      await setUserStatus(VIEWER.id, "active");
    }
  });

  it("改资料重签后旧 token 被吊销，新 token 可用（注销不会留下影子会话）", async () => {
    const admin = {
      id: "usr_admin",
      email: "admin@knowledgeai.dev",
      name: "李芳（Admin）",
      role: "admin" as Role,
    };
    const oldToken = await createToken(admin, 60, { jti: "ses_me_rotate" });

    const res = await PATCH(
      new Request("http://localhost/api/auth/me", {
        method: "PATCH",
        headers: { cookie: `kai-token=${oldToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "李芳" }),
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; user: { name: string } };
    expect(body.user.name).toBe("李芳");
    expect(body.token).toBeTruthy();

    // 旧 token 的 jti 进撤销名单：旧 token 立即失效，新 token 正常可用
    expect(isJtiRevoked("ses_me_rotate")).toBe(true);
    expect((await GET(meRequest(`kai-token=${oldToken}`))).status).toBe(401);
    expect((await GET(meRequest(`kai-token=${body.token}`))).status).toBe(200);
  });
});
