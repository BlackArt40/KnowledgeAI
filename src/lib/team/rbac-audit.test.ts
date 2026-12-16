// P1: RBAC mutations (invite / accept / revoke / role change / remove) must
// land in the tamper-evident security audit chain with the real actorId, not
// only in the display-only team audit feed.
import { beforeEach, describe, expect, it } from "vitest";

import { listAudit as listSecurityAudit, verifyAuditChain } from "@/lib/security/audit";
import { seed as seedUsers } from "@/lib/auth/store";
import {
  activateMemberByEmail,
  findMemberByEmail,
  inviteMember,
  removeInvitedMemberByEmail,
  removeMember,
  updateMemberRole,
} from "./store";

const ACTOR = "张明（Owner）";
const ACTOR_ID = "usr_owner";

beforeEach(() => {
  for (const key of ["__KAI_USER_STORE__", "__KAI_WORKSPACE_STORE__", "__KAI_TEAM_STORE__", "__KAI_AUDIT_STORE__"]) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  seedUsers();
});

function securityEvent(action: string) {
  return listSecurityAudit({ action }).audit.find((e) => e.action === action);
}

describe("RBAC 变更进入安全审计链", () => {
  it("邀请 / 改角色 / 移除都记录 actorId", async () => {
    const member = inviteMember(
      { name: "审计成员", email: "audit@team.dev", role: "viewer" },
      ACTOR,
      ACTOR_ID
    );

    const invited = securityEvent("team.member_invite");
    expect(invited).toMatchObject({
      actorId: ACTOR_ID,
      actor: ACTOR,
      target: "审计成员",
    });
    expect(invited?.detail).toContain("audit@team.dev");

    await updateMemberRole(member.id, "editor", ACTOR, ACTOR_ID);
    expect(securityEvent("team.member_role_change")).toMatchObject({
      actorId: ACTOR_ID,
      actor: ACTOR,
      target: "审计成员",
      detail: expect.stringContaining("viewer → editor"),
    });

    removeMember(member.id, ACTOR, ACTOR_ID);
    expect(securityEvent("team.member_remove")).toMatchObject({
      actorId: ACTOR_ID,
      actor: ACTOR,
      target: "审计成员",
    });

    // 审计链仍然自洽（每条都有 HMAC 且 prev 链接有效）
    expect(verifyAuditChain()).toMatchObject({ valid: true, brokenAt: -1 });
  });

  it("接受邀请与撤销邀请也带 actorId", async () => {
    inviteMember({ name: "接受者", email: "acceptor@team.dev", role: "viewer" }, ACTOR, ACTOR_ID);
    const accepted = await activateMemberByEmail("acceptor@team.dev", "viewer", "接受者", "usr_acceptor");
    expect(accepted?.status).toBe("active");
    expect(securityEvent("team.member_invite_accept")).toMatchObject({
      actorId: "usr_acceptor",
      actor: "接受者",
    });

    inviteMember({ name: "被撤销者", email: "revoked@team.dev", role: "viewer" }, ACTOR, ACTOR_ID);
    expect(removeInvitedMemberByEmail("revoked@team.dev", ACTOR, ACTOR_ID)).toBe(true);
    expect(findMemberByEmail("revoked@team.dev")).toBeUndefined();
    expect(securityEvent("team.member_invite_revoke")).toMatchObject({
      actorId: ACTOR_ID,
      actor: ACTOR,
      target: "被撤销者",
    });

    expect(verifyAuditChain()).toMatchObject({ valid: true, brokenAt: -1 });
  });
});
