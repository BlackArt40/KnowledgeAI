import { NextResponse } from "next/server";
import { getTeam, updateTeam, listMembers } from "@/lib/team/store";
import { getKbAccess, listAudit, listKbMemberRoles } from "@/lib/team/store";
import { listAllKbs, listDocuments } from "@/lib/kb/store";
import { getRequestUser } from "@/lib/auth/guard";
import { getUserById } from "@/lib/auth/store";
import { can, ROLE_PERMS } from "@/lib/team/rbac";
import { TeamSettingsRequest } from "@kai/shared/contracts/team";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/team - team info + members + stats + shared KB access.
// Audit log and per-member role maps are only returned to managers (or the
// KB's owner); everyone else sees counts, not who-has-what.
export const GET = withRoute("GET /api/team", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const canManage = can(u.role, "member.manage");
  const team = getTeam();
  // 成员列表必须按租户裁剪，否则任何登录用户都能读到
  // 全部工作区成员的邮箱与角色。sharedKbs 早在 已按工作区过滤，此处是对
  // 同一端点的补齐。
  const members = listMembers(u.workspaceId);
  const stats = {
    total: members.length,
    active: members.filter((m) => m.status === "active").length,
    invited: members.filter((m) => m.status === "invited").length,
    owners: members.filter((m) => m.role === "owner").length,
  };
  // Show ALL team KBs: the user's own KBs plus KBs shared by other
  // members (access != "private"). Private KBs are only visible to their owner.
  // Scope to the caller's workspace - without it, a multi-tenant deploy
  // leaked every workspace's KB names through this endpoint.
  const sharedKbs = listAllKbs(u.workspaceId)
    .filter((kb) => {
      if (kb.ownerId === u.id) return true; // always see your own KBs
      const access = getKbAccess(kb.id, kb.name);
      return access !== "private";
    })
    .slice(0, 20)
    .map((kb) => {
      const owner = getUserById(kb.ownerId);
      const roles = listKbMemberRoles(kb.id);
      const rolesByEmail: Record<string, string> = {};
      for (const [uid, role] of Object.entries(roles)) {
        const account = getUserById(uid);
        if (account) rolesByEmail[account.email] = role;
      }
      const isOwner = kb.ownerId === u.id;
      return {
        kbId: kb.id,
        kbName: kb.name,
        access: getKbAccess(kb.id, kb.name),
        docs: listDocuments(kb.id).length,
        ownerName: owner?.name ?? "未知",
        isOwner,
        // Per-member role overrides. Only managers and the KB owner may
        // see the email -> role map; everyone else gets the count so the row
        // can still say "N 位成员可编辑" without leaking team-wide grants.
        memberRoles: canManage || isOwner ? rolesByEmail : {},
        memberRoleCount: Object.keys(roles).length,
      };
    });
  // Audit may contain sensitive activity; restrict to managers.
  const audit = canManage ? listAudit().slice(0, 40) : [];
  return NextResponse.json({
    team,
    members,
    stats,
    sharedKbs,
    audit,
    // UI single source of truth: the same matrix the API enforces, so the
    // team page renders this server-side matrix instead of hardcoded roles.
    permissions: ROLE_PERMS[u.role],
    matrix: ROLE_PERMS,
  });
}

// PATCH /api/team - update team settings (owner only: team.settings)
export const PATCH = withRoute("PATCH /api/team", handlePATCH);
async function handlePATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  if (!can(u.role, "team.settings")) {
    return apiForbidden("权限不足：仅 Owner 可修改团队设置");
  }

  const parsed = await parseBody(req, TeamSettingsRequest);
  if (!parsed.ok) return parsed.response;
  const team = updateTeam(parsed.data);
  return NextResponse.json({ team });
}
