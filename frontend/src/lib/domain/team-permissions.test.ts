import { describe, expect, it } from "vitest";
import {
  canAssignTeamRole,
  canEditSharedKbAccess,
  canManageTeamTarget,
} from "./team-permissions";

describe("team permission state helpers", () => {
  const admin = { id: "u-admin", email: "Admin@Example.com", role: "admin" };
  const managePerms = ["member.manage", "member.invite"];

  it("requires member.manage permission and a resolved actor", () => {
    const target = { email: "viewer@example.com", role: "viewer", userId: "u-viewer" };
    expect(canManageTeamTarget(null, managePerms, target)).toBe(false);
    expect(canManageTeamTarget(admin, ["kb.read"], target)).toBe(false);
    expect(canManageTeamTarget(admin, managePerms, target)).toBe(true);
  });

  it("blocks self-management by case-insensitive email or userId", () => {
    expect(
      canManageTeamTarget(admin, managePerms, {
        email: "admin@example.com",
        role: "viewer",
      })
    ).toBe(false);
    expect(
      canManageTeamTarget(admin, managePerms, {
        email: "renamed@example.com",
        role: "viewer",
        userId: "u-admin",
      })
    ).toBe(false);
    expect(
      canManageTeamTarget({ email: "owner2@example.com", role: "owner" }, managePerms, {
        email: "viewer@example.com",
        role: "viewer",
        userId: null,
      })
    ).toBe(true);
  });

  it("enforces strict hierarchy for peers, owners and unknown roles", () => {
    expect(
      canManageTeamTarget(admin, managePerms, { email: "a@example.com", role: "owner" })
    ).toBe(false);
    expect(
      canManageTeamTarget(admin, managePerms, { email: "b@example.com", role: "admin" })
    ).toBe(false);
    expect(
      canManageTeamTarget(admin, managePerms, { email: "c@example.com", role: "editor" })
    ).toBe(true);
    expect(
      canManageTeamTarget(
        { email: "ghost@example.com", role: "legacy-role" },
        managePerms,
        { email: "c@example.com", role: "viewer" }
      )
    ).toBe(false);
  });

  it("computes assignable roles and shared KB ACL edit permission", () => {
    expect(canAssignTeamRole("owner", "admin")).toBe(true);
    expect(canAssignTeamRole("owner", "owner")).toBe(false);
    expect(canAssignTeamRole("admin", "editor")).toBe(true);
    expect(canAssignTeamRole("admin", "admin")).toBe(false);
    expect(canAssignTeamRole("viewer", "viewer")).toBe(false);
    expect(canAssignTeamRole("admin", "superuser")).toBe(false);
    expect(canAssignTeamRole("unknown", "viewer")).toBe(false);

    expect(canEditSharedKbAccess(["member.manage"], false)).toBe(true);
    expect(canEditSharedKbAccess([], true)).toBe(true);
    expect(canEditSharedKbAccess(["member.manage"], true)).toBe(true);
    expect(canEditSharedKbAccess([], false)).toBe(false);
  });
});
