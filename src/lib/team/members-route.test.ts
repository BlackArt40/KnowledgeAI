// 第 0 批止血：团队成员管理必须校验租户。
// 成员行只按邮箱全局唯一、不带 workspaceId，缺校验时 A 租户的 owner/admin 可以
// 改 B 租户成员的角色，甚至把对方移除（移除会把账号降级成 viewer）。
import { beforeEach, describe, expect, it } from "vitest";
import { PATCH, DELETE } from "@/app/api/team/members/[id]/route";
import { createToken } from "@/lib/auth/session";
import { findUserByEmail, seed as seedUsers } from "@/lib/auth/store";
import { addWorkspaceMember, createWorkspace } from "@/lib/workspace/store";
import { findMemberByEmail, getMember, inviteMember } from "@/lib/team/store";
import { reserveInviteSeat } from "@/lib/team/invite-seats";

const STORE_KEYS = [
  "__KAI_USER_STORE__",
  "__KAI_WORKSPACE_STORE__",
  "__KAI_TEAM_STORE__",
  "__KAI_AUDIT_STORE__",
  "__KAI_NOTIF_STORE__",
  "__KAI_INVITE_SEATS__",
  "__KAI_REVOKED_JTI__",
] as const;

beforeEach(() => {
  for (const k of STORE_KEYS) delete (globalThis as Record<string, unknown>)[k];
  seedUsers();
});

async function cookieFor(email: string): Promise<string> {
  const u = findUserByEmail(email);
  if (!u) throw new Error(`seed user missing: ${email}`);
  const token = await createToken({ id: u.id, email: u.email, name: u.name, role: u.role }, 60);
  return `kai-token=${token}`;
}

function roleRequest(cookie: string, id: string, role: string): Request {
  return new Request(`http://localhost/api/team/members/${id}`, {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ role }),
  });
}

function removeRequest(cookie: string, id: string): Request {
  return new Request(`http://localhost/api/team/members/${id}`, { method: "DELETE", headers: { cookie } });
}

const memberParams = (id: string) => ({ params: Promise.resolve({ id }) });

/** 另一个租户（admin 所有）里的成员：ws_default 的 owner 无权管理。 */
async function foreignMember() {
  const ws = createWorkspace({
    name: "外部租户",
    ownerId: "usr_admin",
    ownerEmail: "admin@knowledgeai.dev",
    ownerName: "李芳（Admin）",
  });
  const member = inviteMember({ name: "外部成员", email: "outsider@other.dev", role: "editor" });
  await addWorkspaceMember(ws.id, member.email);
  return member;
}

describe("PATCH /api/team/members/[id]（租户校验）", () => {
  it("跨租户改角色 404，目标角色不变", async () => {
    const target = await foreignMember();
    const res = await PATCH(roleRequest(await cookieFor("owner@knowledgeai.dev"), target.id, "viewer"), memberParams(target.id));

    expect(res.status).toBe(404);
    expect(getMember(target.id)?.role).toBe("editor");
  });

  it("同租户改角色仍然可用", async () => {
    const target = findMemberByEmail("editor@knowledgeai.dev")!;
    const res = await PATCH(roleRequest(await cookieFor("owner@knowledgeai.dev"), target.id, "viewer"), memberParams(target.id));

    expect(res.status).toBe(200);
    expect(getMember(target.id)?.role).toBe("viewer");
  });

  it("本租户的待接受邀请也能改角色（尚未写入 ws.members，靠邀请占位归属）", async () => {
    const pending = inviteMember({ name: "", email: "pending@knowledgeai.dev", role: "viewer" });
    reserveInviteSeat("ws_default", pending.email, "viewer");

    const res = await PATCH(roleRequest(await cookieFor("owner@knowledgeai.dev"), pending.id, "editor"), memberParams(pending.id));

    expect(res.status).toBe(200);
    expect(getMember(pending.id)?.role).toBe("editor");
  });
});

describe("DELETE /api/team/members/[id]（租户校验）", () => {
  it("跨租户移除 404，成员行与账号角色都保留", async () => {
    const target = await foreignMember();
    const res = await DELETE(removeRequest(await cookieFor("owner@knowledgeai.dev"), target.id), memberParams(target.id));

    expect(res.status).toBe(404);
    expect(getMember(target.id)).toBeTruthy();
    expect(getMember(target.id)?.role).toBe("editor");
  });

  it("同租户移除仍然可用", async () => {
    const guest = inviteMember({ name: "访客", email: "guest@knowledgeai.dev", role: "viewer" });
    await addWorkspaceMember("ws_default", guest.email);

    const res = await DELETE(removeRequest(await cookieFor("owner@knowledgeai.dev"), guest.id), memberParams(guest.id));

    expect(res.status).toBe(200);
    expect(getMember(guest.id)).toBeUndefined();
  });
});
