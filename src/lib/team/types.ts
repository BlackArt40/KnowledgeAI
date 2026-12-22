import type { Role } from "@/lib/roles";
export type { Role };
export type MemberStatus = "active" | "invited" | "suspended";
export type KbAccess = "view" | "edit" | "private";
/** Per-KB member role override (KB Owner / Editor / Viewer).
 *  Commenter is intentionally omitted - the system has no KB comment feature
 *  yet, so it would be indistinguishable from Viewer (read-only). */
export type KbMemberRole = "editor" | "viewer";

/** Document-level access. Undefined = inherit the KB-level access. */
export type DocAccess = "view" | "edit" | "private";

export interface Member {
  id: string;
  /** Account user id when the member has a registered user (canonical key).
   *  Undefined only for pending invitations / demo roster rows with no account. */
  userId?: string;
  name: string;
  email: string;
  role: Role;
  status: MemberStatus;
  lastActiveAt: number;
  joinedAt: number;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
  createdAt: number;
}

export interface Team {
  id: string;
  name: string;
  logoInitial: string;
  plan: string;
  createdAt: number;
}
