// Unit tests for WorkspaceMember persistence & hydration (no live DB required).
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const state = {
    enabled: true,
    dbAvailable: true,
    workspaceUpsert: vi.fn(async (..._args: unknown[]) => undefined),
    wmUpsert: vi.fn(async (..._args: unknown[]) => undefined),
    wmDeleteMany: vi.fn(async () => ({})),
    wmFindMany: vi.fn(async () => [] as Array<Record<string, unknown>>),
    wsFindMany: vi.fn(async () => [] as Array<Record<string, unknown>>),
    userFindMany: vi.fn(async () => [] as Array<Record<string, unknown>>),
    tmFindMany: vi.fn(async () => [] as Array<Record<string, unknown>>),
  };
  return state;
});

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: () => mocks.enabled,
  getDb: async () =>
    mocks.dbAvailable
      ? {
          workspace: { upsert: mocks.workspaceUpsert, findMany: mocks.wsFindMany },
          workspaceMember: {
            upsert: mocks.wmUpsert,
            deleteMany: mocks.wmDeleteMany,
            findMany: mocks.wmFindMany,
          },
          user: { findMany: mocks.userFindMany },
          teamMember: { findMany: mocks.tmFindMany },
        }
      : null,
}));

vi.mock("@/lib/observability/log", () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  persistWorkspace,
  persistWorkspaceMember,
  persistWorkspaceMembers,
  deleteWorkspaceMemberFromDb,
} from "./persist/workspace";
import { hydrateWorkspaceMembers } from "./hydrate/admin-team";
import {
  getWorkspaceMemberRecord,
  listWorkspaceMemberRecords,
} from "@/lib/workspace/member-store";

const baseWs = {
  id: "ws_db_1",
  name: "DB WS",
  plan: "pro",
  ownerId: "u_owner",
  brandColor: "#000000",
  memberIds: ["u_owner", "u_m"],
  createdAt: 1_700_000_000_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.dbAvailable = true;
  mocks.workspaceUpsert.mockResolvedValue(undefined);
  mocks.wmUpsert.mockResolvedValue(undefined);
  mocks.wmDeleteMany.mockResolvedValue({});
  mocks.wmFindMany.mockResolvedValue([]);
  mocks.wsFindMany.mockResolvedValue([]);
  mocks.userFindMany.mockResolvedValue([]);
  mocks.tmFindMany.mockResolvedValue([]);
  delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_MEMBER_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_WORKSPACE_STORE__;
});

describe("persistWorkspace / WorkspaceMember persistence", () => {
  it("persistWorkspace never writes legacy members column to DB", async () => {
    expect(await persistWorkspace(baseWs)).toBe(true);
    const arg = mocks.workspaceUpsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect("members" in arg.create).toBe(false);
    expect("members" in arg.update).toBe(false);
  });

  it("no-ops cleanly when DB disabled or unavailable", async () => {
    mocks.enabled = false;
    expect(await persistWorkspace(baseWs)).toBe(true);
    expect(await persistWorkspaceMember({ workspaceId: "w", userId: "u", role: "viewer" })).toBe(true);
    expect(await persistWorkspaceMembers([{ workspaceId: "w", userId: "u", role: "viewer" }])).toBe(true);
    expect(await deleteWorkspaceMemberFromDb("w", "u")).toBe(true);
    expect(mocks.workspaceUpsert).not.toHaveBeenCalled();

    mocks.enabled = true;
    mocks.dbAvailable = false;
    expect(await persistWorkspace(baseWs)).toBe(true);
    expect(await persistWorkspaceMember({ workspaceId: "w", userId: "u", role: "viewer" })).toBe(true);
    expect(await deleteWorkspaceMemberFromDb("w", "u")).toBe(true);
  });

  it("persistWorkspaceMember upserts compound key with uppercase Role and optional joinedAt", async () => {
    const ts = 1_700_000_123_456;
    expect(await persistWorkspaceMember({ workspaceId: "ws1", userId: "u1", role: "editor", joinedAt: ts })).toBe(true);
    expect(mocks.wmUpsert).toHaveBeenCalledWith({
      where: { workspaceId_userId: { workspaceId: "ws1", userId: "u1" } },
      update: { role: "EDITOR" },
      create: { workspaceId: "ws1", userId: "u1", role: "EDITOR", joinedAt: new Date(ts) },
    });

    await persistWorkspaceMember({ workspaceId: "ws1", userId: "u2", role: "viewer" });
    const second = mocks.wmUpsert.mock.calls[1][0] as { create: Record<string, unknown> };
    expect("joinedAt" in second.create).toBe(false);
  });

  it("returns false on DB failure; batch stops at first failure", async () => {
    mocks.wmUpsert.mockRejectedValueOnce(new Error("db down"));
    expect(await persistWorkspaceMember({ workspaceId: "ws1", userId: "u1", role: "admin" })).toBe(false);

    mocks.wmUpsert.mockClear();
    mocks.wmUpsert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("fail row 2"));
    const ok = await persistWorkspaceMembers([
      { workspaceId: "ws1", userId: "u1", role: "viewer" },
      { workspaceId: "ws1", userId: "u2", role: "viewer" },
      { workspaceId: "ws1", userId: "u3", role: "viewer" },
    ]);
    expect(ok).toBe(false);
    expect(mocks.wmUpsert).toHaveBeenCalledTimes(2);
    expect(await persistWorkspaceMembers([])).toBe(true);
  });

  it("persistWorkspace catches errors and returns false", async () => {
    mocks.workspaceUpsert.mockRejectedValueOnce(new Error("ws fail"));
    expect(await persistWorkspace(baseWs)).toBe(false);
  });

  it("deleteWorkspaceMemberFromDb deletes by workspace+user and returns false on error", async () => {
    expect(await deleteWorkspaceMemberFromDb("ws1", "u1")).toBe(true);
    expect(mocks.wmDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws1", userId: "u1" } });
    mocks.wmDeleteMany.mockRejectedValueOnce(new Error("del fail"));
    expect(await deleteWorkspaceMemberFromDb("ws1", "u1")).toBe(false);
  });
});

describe("hydrateWorkspaceMembers", () => {
  it("returns 0 when DB unavailable", async () => {
    mocks.dbAvailable = false;
    expect(await hydrateWorkspaceMembers()).toBe(0);
  });

  it("loads DB rows, forces owner role, syncs ws.memberIds and merges legacy fallback rows", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    mocks.wmFindMany.mockResolvedValue([
      { workspaceId: "ws_db", userId: "u_m1", role: "ADMIN", joinedAt: now },
    ]);
    mocks.wsFindMany.mockResolvedValue([
      { id: "ws_db", ownerId: "u_owner", members: ["u_m1", "u_ignored"], createdAt: now },
      { id: "ws_legacy", ownerId: "u_owner2", members: ["M2@Example.com", "usr_external_id"], createdAt: now },
    ]);
    mocks.userFindMany.mockResolvedValue([
      { id: "u_owner", email: "owner@example.com", role: "VIEWER" },
      { id: "u_owner2", email: "owner2@example.com", role: "VIEWER" },
      { id: "u_m1", email: "m1@example.com", role: "VIEWER" },
      { id: "u_m2", email: "m2@example.com", role: "EDITOR" },
    ]);
    // TeamMember editor override on u_m2 should win over User.role when present
    mocks.tmFindMany.mockResolvedValue([{ userId: "u_m2", role: "VIEWER" }]);
    (globalThis as Record<string, unknown>).__KAI_WORKSPACE_STORE__ = new Map([
      ["ws_db", { id: "ws_db", memberIds: [] }],
      ["ws_legacy", { id: "ws_legacy", memberIds: [] }],
    ]);

    const count = await hydrateWorkspaceMembers();
    expect(count).toBe(5); // ws_db owner+m1 + ws_legacy owner2+m2 (+ external id in memory)
    expect(getWorkspaceMemberRecord("ws_db", "u_owner")?.role).toBe("owner");
    expect(getWorkspaceMemberRecord("ws_db", "u_m1")?.role).toBe("admin");
    // Fallback from legacy w.members: email mapped case-insensitively; TeamMember role projected
    expect(getWorkspaceMemberRecord("ws_legacy", "u_m2")?.role).toBe("viewer");
    expect(getWorkspaceMemberRecord("ws_legacy", "usr_external_id")?.role).toBe("viewer");
    // ws with existing DB member row does not re-import legacy array entries
    expect(getWorkspaceMemberRecord("ws_db", "u_ignored")).toBeUndefined();

    // memberIds mirror synced in __KAI_WORKSPACE_STORE__
    const wsSlot = (globalThis as unknown as { __KAI_WORKSPACE_STORE__: Map<string, { memberIds: string[] }> }).__KAI_WORKSPACE_STORE__;
    expect(wsSlot.get("ws_db")!.memberIds).toEqual(expect.arrayContaining(["u_owner", "u_m1"]));
    expect(wsSlot.get("ws_legacy")!.memberIds).toEqual(expect.arrayContaining(["u_owner2", "u_m2"]));

    // Self-heal persisted fallback rows ONLY for users that exist in User table (FK safety)
    const persistedUserIds = mocks.wmUpsert.mock.calls.map(
      (c) => (c[0] as { create: { userId: string } }).create.userId
    );
    expect(persistedUserIds).toContain("u_owner");
    expect(persistedUserIds).toContain("u_m2");
    expect(persistedUserIds).not.toContain("usr_external_id");
  });

  it("works without __KAI_WORKSPACE_STORE__ slot and throws on DB query error", async () => {
    await expect(hydrateWorkspaceMembers()).resolves.toBe(0);
    mocks.wsFindMany.mockRejectedValueOnce(new Error("query failed"));
    await expect(hydrateWorkspaceMembers()).rejects.toThrow("query failed");
    expect(listWorkspaceMemberRecords("ws_db")).toEqual([]);
  });
});
