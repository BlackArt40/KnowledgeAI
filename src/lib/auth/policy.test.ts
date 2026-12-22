// Unit tests: auth/policy (pure authorization policy).
// Covers the role capability matrix (moved from team/rbac) and the KB /
// document access decisions that team/store + kb/store now delegate to.
import { describe, expect, it } from "vitest";
import {
  assignableRoles,
  atLeastRole,
  can,
  decideDocAccess,
  decideKbAccess,
  isRole,
  outranks,
  ROLE_ORDER,
  ROLE_PERMS,
  ROLE_RANK,
  type AccessMode,
  type KbAccessFacts,
} from "./policy";
import type { DocAccess, KbAccess, KbMemberRole } from "@/lib/team/types";

const WS = "ws_a";
const OTHER_WS = "ws_b";
const OWNER = "usr_owner";
const MEMBER = "usr_member";

const KB = { ownerId: OWNER, workspaceId: WS };
const actor = (id: string, workspaceId = WS) => ({ id, workspaceId });
const facts = (memberRole: KbMemberRole | null, kbAccess: KbAccess): KbAccessFacts => ({
  memberRole,
  kbAccess,
});

describe("role capability matrix", () => {
  it("owner has every permission; capabilities are inherited up the tiers", () => {
    const owned = new Set(ROLE_PERMS.owner);
    for (const role of ROLE_ORDER) {
      for (const p of ROLE_PERMS[role]) expect(owned.has(p)).toBe(true);
    }
    expect(can("owner", "billing.manage")).toBe(true);
    expect(can("admin", "member.manage")).toBe(true);
    expect(can("admin", "billing.manage")).toBe(false);
    expect(can("editor", "agent.run")).toBe(true);
    expect(can("viewer", "agent.run")).toBe(false);
  });

  it("role hierarchy helpers", () => {
    expect(ROLE_ORDER).toEqual(["owner", "admin", "editor", "viewer"]);
    expect(ROLE_ORDER.map((r) => ROLE_RANK[r])).toEqual([0, 1, 2, 3]);
    expect(outranks("owner", "admin")).toBe(true);
    expect(outranks("admin", "admin")).toBe(false);
    expect(assignableRoles("admin")).toEqual(["editor", "viewer"]);
    expect(isRole("editor")).toBe(true);
    expect(isRole("editor ")).toBe(false);
    expect(atLeastRole("owner", "admin")).toBe(true);
    expect(atLeastRole("admin", "admin")).toBe(true);
    expect(atLeastRole("editor", "admin")).toBe(false);
    expect(atLeastRole("editor", "editor")).toBe(true);
    expect(atLeastRole("viewer", "editor")).toBe(false);
  });
});

describe("decideKbAccess", () => {
  it("workspace mismatch denies outright — even to the KB owner with an editor role", () => {
    for (const mode of ["view", "edit"] as AccessMode[]) {
      for (const memberRole of [null, "viewer", "editor"] as KbMemberRole[]) {
        for (const kbAccess of ["view", "edit", "private"] as KbAccess[]) {
          expect(
            decideKbAccess({
              actor: actor(OWNER, OTHER_WS),
              kb: KB,
              facts: facts(memberRole, kbAccess),
              mode,
            })
          ).toBe(false);
          expect(
            decideKbAccess({
              actor: actor(MEMBER, OTHER_WS),
              kb: KB,
              facts: facts(memberRole, kbAccess),
              mode,
            })
          ).toBe(false);
        }
      }
    }
  });

  it("owner always has view + edit access in the KB's workspace", () => {
    for (const kbAccess of ["view", "edit", "private"] as KbAccess[]) {
      expect(decideKbAccess({ actor: actor(OWNER), kb: KB, facts: facts(null, kbAccess), mode: "view" })).toBe(true);
      expect(decideKbAccess({ actor: actor(OWNER), kb: KB, facts: facts(null, kbAccess), mode: "edit" })).toBe(true);
    }
  });

  it("non-owner with no per-KB role inherits shared KB access", () => {
    const view = { actor: actor(MEMBER), kb: KB };
    expect(decideKbAccess({ ...view, facts: facts(null, "view"), mode: "view" })).toBe(true);
    expect(decideKbAccess({ ...view, facts: facts(null, "view"), mode: "edit" })).toBe(false);
    expect(decideKbAccess({ ...view, facts: facts(null, "edit"), mode: "view" })).toBe(true);
    expect(decideKbAccess({ ...view, facts: facts(null, "edit"), mode: "edit" })).toBe(true);
    expect(decideKbAccess({ ...view, facts: facts(null, "private"), mode: "view" })).toBe(false);
    expect(decideKbAccess({ ...view, facts: facts(null, "private"), mode: "edit" })).toBe(false);
  });

  it("per-KB member role overrides the shared access", () => {
    const view = { actor: actor(MEMBER), kb: KB };
    // viewer role: grants view even on a private KB, never edit on its own
    expect(decideKbAccess({ ...view, facts: facts("viewer", "private"), mode: "view" })).toBe(true);
    expect(decideKbAccess({ ...view, facts: facts("viewer", "private"), mode: "edit" })).toBe(false);
    expect(decideKbAccess({ ...view, facts: facts("viewer", "view"), mode: "edit" })).toBe(false);
    // ...but a viewer still inherits an explicit KB-level "edit" shared access
    expect(decideKbAccess({ ...view, facts: facts("viewer", "edit"), mode: "edit" })).toBe(true);
    // editor role grants view + edit regardless of shared access
    expect(decideKbAccess({ ...view, facts: facts("editor", "private"), mode: "view" })).toBe(true);
    expect(decideKbAccess({ ...view, facts: facts("editor", "private"), mode: "edit" })).toBe(true);
    expect(decideKbAccess({ ...view, facts: facts("editor", "view"), mode: "edit" })).toBe(true);
  });
});

describe("decideDocAccess", () => {
  const docInput = (
    docAccess: DocAccess | null,
    memberRole: KbMemberRole | null,
    kbAccess: KbAccess,
    mode: AccessMode,
    id = MEMBER,
    workspaceId = WS
  ) =>
    decideDocAccess({
      actor: actor(id, workspaceId),
      kb: KB,
      facts: facts(memberRole, kbAccess),
      doc: { access: docAccess },
      mode,
    });

  it("workspace mismatch denies for every role/override combination (incl. doc edit override)", () => {
    for (const mode of ["view", "edit"] as AccessMode[]) {
      for (const memberRole of [null, "viewer", "editor"] as KbMemberRole[]) {
        for (const kbAccess of ["view", "edit", "private"] as KbAccess[]) {
          for (const docAccess of [null, "view", "edit", "private"] as (DocAccess | null)[]) {
            // KB owner whose request operates in another workspace: denied
            expect(docInput(docAccess, memberRole, kbAccess, mode, OWNER, OTHER_WS)).toBe(false);
            expect(docInput(docAccess, memberRole, kbAccess, mode, MEMBER, OTHER_WS)).toBe(false);
          }
        }
      }
    }
  });

  it("owner sees and edits every document in their workspace", () => {
    for (const docAccess of [null, "view", "edit", "private"] as (DocAccess | null)[]) {
      expect(docInput(docAccess, null, "private", "view", OWNER)).toBe(true);
      expect(docInput(docAccess, null, "private", "edit", OWNER)).toBe(true);
    }
  });

  it("private documents are owner-only, even for a per-KB editor", () => {
    for (const mode of ["view", "edit"] as AccessMode[]) {
      expect(docInput("private", "editor", "edit", mode)).toBe(false);
      expect(docInput("private", null, "edit", mode)).toBe(false);
    }
  });

  it("a doc-level edit override grants edit (within the tenant) even on a view-only KB", () => {
    expect(docInput("edit", null, "view", "edit")).toBe(true);
    expect(docInput("edit", null, "private", "edit")).toBe(true);
    // view still follows the KB decision (doc-level edit only elevates edit)
    expect(docInput("edit", null, "private", "view")).toBe(false);
    expect(docInput("edit", null, "view", "view")).toBe(true);
  });

  it("missing/null doc access inherits the KB decision", () => {
    expect(docInput(null, null, "view", "view")).toBe(true);
    expect(docInput(null, null, "view", "edit")).toBe(false);
    expect(docInput(null, "editor", "private", "edit")).toBe(true);
    expect(docInput("view", null, "private", "view")).toBe(false);
  });
});
