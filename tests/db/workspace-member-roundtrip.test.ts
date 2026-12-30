// 真库回归：WorkspaceMember 写穿 / 删除 / 水合重建 / 级联删除 / DB-first 语义。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

import { createPgAdapter } from "@/lib/db/adapter";
import { createEmptyWorkspaceStore } from "@/lib/db/store-factories";
import { createEmptyWorkspaceMemberStore } from "@/lib/db/store-factories";
import {
  persistWorkspace,
  persistWorkspaceMember,
  persistWorkspaceMembers,
  deleteWorkspaceMemberFromDb,
} from "@/lib/db/persist/workspace";
import { hydrateWorkspace, hydrateWorkspaceMembers } from "@/lib/db/hydrate/admin-team";
import {
  getWorkspaceMemberRecord,
  listWorkspaceMemberRecords,
  setWorkspaceMemberLocal,
} from "@/lib/workspace/member-store";
import {
  addWorkspaceMember,
  getWorkspaceRole,
  removeWorkspaceMember,
  setWorkspaceMemberRole,
} from "@/lib/workspace/store";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
process.env.DATABASE_URL = DB_URL ?? "";

const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "") });
const PREFIX = `wsm_${Date.now().toString(36)}`;
const WS_ID = `${PREFIX}_ws`;
const OWNER_ID = `${PREFIX}_owner`;
const MEMBER_ID = `${PREFIX}_member`;

const g = globalThis as unknown as Record<string, unknown>;

async function createFixtures() {
  await prisma.user.createMany({
    data: [
      { id: OWNER_ID, email: `${OWNER_ID}@example.test`, name: "Owner", role: "EDITOR", status: "ACTIVE" },
      { id: MEMBER_ID, email: `${MEMBER_ID}@example.test`, name: "Member", role: "VIEWER", status: "ACTIVE" },
    ],
  });
  await prisma.workspace.create({
    data: { id: WS_ID, name: "WorkspaceMember RT", ownerId: OWNER_ID, members: [OWNER_ID, MEMBER_ID], plan: "pro" },
  });
}

async function cleanup() {
  if (!DB_URL) return;
  await prisma.workspaceMember.deleteMany({ where: { workspaceId: { startsWith: PREFIX } } });
  await prisma.workspace.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
}

beforeAll(async () => {
  if (DB_URL) await prisma.$connect();
});

beforeEach(async () => {
  await cleanup();
  g.__KAI_WORKSPACE_STORE__ = createEmptyWorkspaceStore();
  g.__KAI_WORKSPACE_MEMBER_STORE__ = createEmptyWorkspaceMemberStore();
});

afterAll(async () => {
  if (!DB_URL) return;
  await cleanup();
  await prisma.$disconnect();
});

suite("WorkspaceMember real-DB roundtrip", () => {
  it("upsert → update → delete roundtrip writes DB rows and never touches Workspace.members column", async () => {
    await createFixtures();
    const wsRowBefore = await prisma.workspace.findUnique({ where: { id: WS_ID } });

    expect(await persistWorkspace({
      id: wsRowBefore!.id, name: wsRowBefore!.name, plan: wsRowBefore!.plan, ownerId: wsRowBefore!.ownerId,
      brandColor: "#111111", memberIds: ["changed"], createdAt: wsRowBefore!.createdAt.getTime(),
    })).toBe(true);
    const wsRowAfter = await prisma.workspace.findUnique({ where: { id: WS_ID } });
    expect(wsRowAfter!.members).toEqual([OWNER_ID, MEMBER_ID]); // legacy column untouched
    expect(wsRowAfter!.brandColor).toBe("#111111");

    expect(await persistWorkspaceMember({ workspaceId: WS_ID, userId: MEMBER_ID, role: "editor" })).toBe(true);
    let dbRow = await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: WS_ID, userId: MEMBER_ID } },
    });
    expect(dbRow?.role).toBe("EDITOR");

    expect(await persistWorkspaceMembers([{ workspaceId: WS_ID, userId: OWNER_ID, role: "owner" }])).toBe(true);
    expect(await persistWorkspaceMember({ workspaceId: WS_ID, userId: MEMBER_ID, role: "admin" })).toBe(true);
    dbRow = await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: WS_ID, userId: MEMBER_ID } },
    });
    expect(dbRow?.role).toBe("ADMIN");
    expect(await prisma.workspaceMember.count({ where: { workspaceId: WS_ID } })).toBe(2);

    expect(await deleteWorkspaceMemberFromDb(WS_ID, MEMBER_ID)).toBe(true);
    // Idempotent delete of already-deleted row still returns true
    expect(await deleteWorkspaceMemberFromDb(WS_ID, MEMBER_ID)).toBe(true);
    expect(await prisma.workspaceMember.count({ where: { workspaceId: WS_ID } })).toBe(1);
  });

  it("hydration rebuilds member store, roles and memberIds mirror; fallback backfills bare legacy workspace", async () => {
    await createFixtures();
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: WS_ID, userId: MEMBER_ID, role: "ADMIN" },
        { workspaceId: WS_ID, userId: OWNER_ID, role: "VIEWER" }, // wrong in DB; owner forced owner on hydrate
      ],
    });
    // Second legacy workspace with NO WorkspaceMember rows (backfill/heal path).
    const legacyWs = `${WS_ID}_legacy`;
    await prisma.workspace.create({
      data: { id: legacyWs, name: "Legacy", ownerId: OWNER_ID, members: [MEMBER_ID] },
    });

    await hydrateWorkspace();
    const count = await hydrateWorkspaceMembers();
    expect(count).toBeGreaterThanOrEqual(4);
    expect(getWorkspaceRole(WS_ID, OWNER_ID)).toBe("owner");
    expect(getWorkspaceRole(WS_ID, MEMBER_ID)).toBe("admin");
    expect(getWorkspaceRole(legacyWs, MEMBER_ID)).toBe("viewer"); // from TeamMember/User.role VIEWER
    expect(listWorkspaceMemberRecords(WS_ID)).toHaveLength(2);

    // Bare legacy workspace fallback was persisted to WorkspaceMember table (self-heal).
    const healed = await prisma.workspaceMember.findMany({ where: { workspaceId: legacyWs } });
    expect(healed.map((r) => r.userId).sort()).toEqual([OWNER_ID, MEMBER_ID].sort());

    // Simulate process restart: clear both memory slots and re-hydrate from DB only.
    g.__KAI_WORKSPACE_STORE__ = createEmptyWorkspaceStore();
    g.__KAI_WORKSPACE_MEMBER_STORE__ = createEmptyWorkspaceMemberStore();
    await hydrateWorkspace();
    await hydrateWorkspaceMembers();
    expect(getWorkspaceRole(WS_ID, MEMBER_ID)).toBe("admin");
    expect(getWorkspaceRole(legacyWs, MEMBER_ID)).toBe("viewer");
  });

  it("workspace store DB-first add/role/remove persists before memory mutation", async () => {
    await createFixtures();
    await persistWorkspace({
      id: WS_ID, name: "WorkspaceMember RT", plan: "pro", ownerId: OWNER_ID,
      brandColor: "#111111", createdAt: Date.now(),
    });
    (g.__KAI_WORKSPACE_STORE__ as Map<string, unknown>).set(WS_ID, {
      id: WS_ID, name: "WorkspaceMember RT", plan: "pro", ownerId: OWNER_ID,
      memberIds: [OWNER_ID], createdAt: Date.now(), brandColor: "#111111",
    });
    setWorkspaceMemberLocal({ workspaceId: WS_ID, userId: OWNER_ID, role: "owner", joinedAt: Date.now() });

    await addWorkspaceMember(WS_ID, MEMBER_ID, "editor");
    expect(getWorkspaceMemberRecord(WS_ID, MEMBER_ID)?.role).toBe("editor");
    expect((await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: WS_ID, userId: MEMBER_ID } },
    }))?.role).toBe("EDITOR");

    await setWorkspaceMemberRole(WS_ID, MEMBER_ID, "viewer");
    expect((await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: WS_ID, userId: MEMBER_ID } },
    }))?.role).toBe("VIEWER");

    await removeWorkspaceMember(WS_ID, MEMBER_ID);
    expect(getWorkspaceMemberRecord(WS_ID, MEMBER_ID)).toBeUndefined();
    expect(await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: WS_ID, userId: MEMBER_ID } },
    })).toBeNull();
  });

  it("DB FK cascade removes WorkspaceMember rows when Workspace or User is deleted", async () => {
    await createFixtures();
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: WS_ID, userId: MEMBER_ID, role: "VIEWER" },
        { workspaceId: WS_ID, userId: OWNER_ID, role: "OWNER" },
      ],
    });
    expect(await prisma.workspaceMember.count({ where: { workspaceId: WS_ID } })).toBe(2);

    // User delete cascades their membership rows.
    await prisma.user.delete({ where: { id: MEMBER_ID } });
    expect(await prisma.workspaceMember.count({ where: { workspaceId: WS_ID } })).toBe(1);

    // Workspace delete cascades remaining membership rows.
    await prisma.workspace.delete({ where: { id: WS_ID } });
    expect(await prisma.workspaceMember.count({ where: { workspaceId: WS_ID } })).toBe(0);
  });
});
