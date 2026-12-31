// 团队权限态纯函数：由后端下发的 permissions + 当前角色派生按钮/操作可见性。
// 只负责 UI 层预判（最终授权仍由服务端路由校验），规则与后端 outranks 对齐：
// 同级/上级不可管理、Owner 不可通过成员接口授予。

const ROLE_RANK: Record<string, number> = { owner: 0, admin: 1, editor: 2, viewer: 3 };

export interface TeamPermissionActor {
  id?: string;
  email?: string;
  role: string;
}

export interface TeamPermissionTarget {
  email: string;
  role: string;
  userId?: unknown;
}

export function canManageTeamTarget(
  actor: TeamPermissionActor | null,
  permissions: readonly string[],
  target: TeamPermissionTarget
): boolean {
  if (!permissions.includes("member.manage")) return false;
  if (!actor) return false;
  if (actor.email && target.email.toLowerCase() === actor.email.toLowerCase()) return false;
  if (target.userId != null && actor.id !== undefined && target.userId === actor.id) return false;
  const myRank = ROLE_RANK[actor.role] ?? 99;
  return myRank < (ROLE_RANK[target.role] ?? 99);
}

/** 严格低于 actorRole 且非 Owner 的角色才可授予；未知角色层级返回 false。 */
export function canAssignTeamRole(actorRole: string, targetRole: string): boolean {
  if (targetRole === "owner" || !(targetRole in ROLE_RANK)) return false;
  const myRank = ROLE_RANK[actorRole] ?? 99;
  return myRank < ROLE_RANK[targetRole];
}

/** 管理者可改任意共享库 ACL；KB 所有者可改自己的库。 */
export function canEditSharedKbAccess(permissions: readonly string[], isOwner: boolean): boolean {
  return permissions.includes("member.manage") || isOwner;
}
