// ---------------------------------------------------------------------------
// Authorization policy — the single home for access decisions.
//
// PURE module: no store/DB imports, no request objects. Callers resolve the
// facts (role, per-KB member role, shared KB access, document access) from
// their stores and delegate here, so precedence rules live in one place:
//
//   tenant (workspace) boundary -> ownership -> per-KB member role override
//   -> document access override -> shared access -> default deny.
//
// The tenant boundary is checked FIRST for both KB and document decisions:
// a workspace mismatch denies outright, even to the KB owner and even when
// the document carries an explicit "edit" override. Never check ownership or
// document access before the workspace boundary.
//
// Role capabilities (can/outranks/assignableRoles) moved here from
// team/rbac.ts; that path re-exports this module for compatibility.
// ---------------------------------------------------------------------------

import type { Role } from "@/lib/roles";
import type { DocAccess, KbAccess, KbMemberRole } from "@/lib/team/types";

// ── Role capabilities ────────────────────────────────────────────────────

/** Every capability the API can gate on. Keep this list as the single source
 *  of truth: routes pass these literals to `can()` and the team permission
 *  matrix renders exactly this set. */
export type Permission =
  | "kb.read"
  | "kb.create"
  | "kb.edit"
  | "kb.delete"
  | "chat.use"
  | "agent.run"
  | "member.invite"
  | "member.manage"
  | "team.settings"
  | "billing.manage";

// Roles build on the tier below instead of repeating the whole list, so a new
// capability added to a lower tier is inherited upwards automatically.
const VIEWER: Permission[] = ["kb.read", "chat.use"];
const EDITOR: Permission[] = [...VIEWER, "kb.create", "kb.edit", "agent.run"];
const ADMIN: Permission[] = [...EDITOR, "kb.delete", "member.invite", "member.manage"];
const OWNER: Permission[] = [...ADMIN, "team.settings", "billing.manage"];

export const ROLE_PERMS: Record<Role, Permission[]> = {
  owner: OWNER,
  admin: ADMIN,
  editor: EDITOR,
  viewer: VIEWER,
};

/** Capability check. `permission` is the literal union, so a typo at a route
 *  call site is a compile error (it used to be hidden behind `as never`). */
export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMS[role].some((p) => p === permission);
}

/** Highest → lowest. Also the option order in every role picker. */
export const ROLE_ORDER: Role[] = ["owner", "admin", "editor", "viewer"];

/** 0 = highest. Used for "who may manage whom" comparisons; never persist it. */
export const ROLE_RANK: Record<Role, number> = {
  owner: 0,
  admin: 1,
  editor: 2,
  viewer: 3,
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && value in ROLE_RANK;
}

/** True when `role` is at or above `minRole` in the hierarchy
 *  (e.g. minRole "editor" allows owner / admin / editor). */
export function atLeastRole(role: Role, minRole: Role): boolean {
  return ROLE_RANK[role] <= ROLE_RANK[minRole];
}

/** True when `actor` sits strictly above `target` in the role hierarchy.
 *  Peers and superiors are out of reach: an admin cannot demote another admin,
 *  and nobody can manage the owner. */
export function outranks(actor: Role, target: Role): boolean {
  return ROLE_RANK[actor] < ROLE_RANK[target];
}

/** Roles the actor may hand out / invite at: strictly below their own rank.
 *  An admin cannot mint peers (or owners); an owner can appoint admins. */
export function assignableRoles(actor: Role): Role[] {
  return ROLE_ORDER.filter((role) => outranks(actor, role));
}

// ── KB + document access ─────────────────────────────────────────────────

export type AccessMode = "view" | "edit";

/** KB-level facts resolved by the caller's data adapter (team store). */
export interface KbAccessFacts {
  /** Per-KB member role override (viewer/editor), null when none is set. */
  memberRole: KbMemberRole | null;
  /** Effective shared access of the KB: "view" | "edit" | "private". */
  kbAccess: KbAccess;
}

export interface KbDecisionInput {
  /** Requesting user: id + the workspace the request operates in. */
  actor: { id: string; workspaceId: string };
  /** The KB: owning user + owning workspace (tenant boundary). */
  kb: { ownerId: string; workspaceId: string };
  facts: KbAccessFacts;
  mode?: AccessMode;
}

/** Decide whether `actor` may view/edit a knowledge base.
 *
 *  - Workspace mismatch (caller vs KB) → false, even for the KB owner.
 *  - Owner → true.
 *  - Edit: per-KB "editor" role grants edit; otherwise shared access "edit".
 *  - View: any per-KB role (viewer/editor) grants view; otherwise shared
 *    access must not be "private".
 */
export function decideKbAccess(input: KbDecisionInput): boolean {
  const { actor, kb, facts } = input;
  const mode = input.mode ?? "view";
  if (actor.workspaceId !== kb.workspaceId) return false;
  if (kb.ownerId === actor.id) return true;
  if (mode === "edit") {
    if (facts.memberRole === "editor") return true;
    return facts.kbAccess === "edit";
  }
  if (facts.memberRole) return true; // viewer or editor override
  return facts.kbAccess !== "private";
}

export interface DocDecisionInput extends KbDecisionInput {
  /** Document-level override; `null`/undefined inherits the KB access. */
  doc: { access?: DocAccess | null };
}

/** Decide whether `actor` may view/edit a document.
 *
 *  - Workspace mismatch → false (checked before any override/ownership).
 *  - Owner → true.
 *  - Document "private" → false (owner-only; already handled above).
 *  - Document "edit" grants edit; otherwise inherits the KB decision.
 *  - Any other doc access (or none) inherits the KB decision for the mode.
 */
export function decideDocAccess(input: DocDecisionInput): boolean {
  const { actor, kb, facts, doc } = input;
  const mode = input.mode ?? "view";
  if (actor.workspaceId !== kb.workspaceId) return false;
  if (kb.ownerId === actor.id) return true;
  const docAccess = doc.access ?? null;
  if (docAccess === "private") return false;
  if (mode === "edit" && docAccess === "edit") return true;
  return decideKbAccess({ actor, kb, facts, mode });
}
