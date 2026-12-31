// 真库回归（第二批）：团队/审计/预留席位 + 后台各域的水合。
//
// 这批文件（persist/team.ts、hydrate/admin-*.ts）此前是真库覆盖率里唯一的 0%：
// 它们全是「单行/整表 merge 进内存 store」的薄封装，单测里没有 Prisma 就拿不到
// 覆盖，因此统一放在这里跑真实 PostgreSQL。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

import { createPgAdapter } from "@/lib/db/adapter";
import {
  createEmptyAdminStore,
  createEmptyApiKeyStore,
  createEmptyUsageStore,
  createEmptyKgStore,
  createEmptyTeamStore,
  createEmptyWebhookStore,
  createEmptyWorkspaceStore,
} from "@/lib/db/store-factories";
import {
  deleteInviteReservation,
  deleteTeamMemberFromDb,
  persistAuditEntry,
  persistAuditEvent,
  persistInviteReservation,
  persistTeam,
  persistTeamMember,
} from "@/lib/db/persist/team";
import { hydrateTeam, hydrateWorkspace } from "@/lib/db/hydrate/admin-team";
import { hydrateInviteReservations } from "@/lib/db/hydrate/admin-billing";
import {
  hydrateApiKeys,
  hydrateKnowledgeGraph,
  hydrateSystemConfig,
  hydrateWebhookSubscriptions,
} from "@/lib/db/hydrate/admin-integrations";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;

process.env.DATABASE_URL = DB_URL ?? "";

const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "") });
const PREFIX = `tadm_${Date.now().toString(36)}`;
const TEAM_ID = "team_default";

const g = globalThis as unknown as Record<string, unknown>;

async function createUser(id: string) {
  return prisma.user.create({
    data: { id, email: `${id}@example.test`, name: "团队成员", role: "EDITOR", status: "ACTIVE" },
  });
}

async function cleanup() {
  if (!DB_URL) return;
  await prisma.teamMember.deleteMany({ where: { teamId: TEAM_ID } });
  await prisma.auditLog.deleteMany({ where: { teamId: TEAM_ID } });
  await prisma.securityAudit.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.teamInviteReservation.deleteMany({ where: { workspaceId: { startsWith: PREFIX } } });
  await prisma.workspace.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.subscription.deleteMany({ where: { userId: { startsWith: PREFIX } } });
  await prisma.invoice.deleteMany({ where: { userId: { startsWith: PREFIX } } });
  await prisma.order.deleteMany({ where: { userId: { startsWith: PREFIX } } });
  await prisma.webhookSubscription.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.systemConfig.deleteMany({ where: { id: 1 } });
  await prisma.botIntegration.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.knowledgeEntity.deleteMany({ where: { kbId: { startsWith: PREFIX } } });
  await prisma.knowledgeRelation.deleteMany({ where: { kbId: { startsWith: PREFIX } } });
  await prisma.apiKey.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.team.deleteMany({ where: { id: TEAM_ID } });
  await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
}

beforeAll(async () => {
  if (DB_URL) await prisma.$connect();
});

beforeEach(async () => {
  g.__KAI_TEAM_STORE__ = createEmptyTeamStore();
  g.__KAI_WORKSPACE_STORE__ = createEmptyWorkspaceStore();
  g.__KAI_USAGE_STORE__ = createEmptyUsageStore();
  g.__KAI_WEBHOOK_STORE__ = createEmptyWebhookStore();
  g.__KAI_ADMIN_STORE__ = createEmptyAdminStore();
  g.__KAI_APIKEY_STORE__ = createEmptyApiKeyStore();
  g.__KAI_GRAPH_STORE__ = createEmptyKgStore();
  await cleanup();
});

afterAll(async () => {
  if (!DB_URL) return;
  await cleanup();
  await prisma.$disconnect();
});

suite("团队 / 审计 / 预留席位", () => {
  it("persistTeam → hydrateTeam 往返（kbMemberRoles 旧邮箱键转换为 userId）", async () => {
    const now = Date.now();
    const userId = `${PREFIX}_kr`;
    await createUser(userId);
    await persistTeam({
      id: TEAM_ID,
      name: "水合团队",
      logoInitial: "H",
      plan: "pro",
      kbAccess: { kb_1: "edit" },
      kbMemberRoles: { kb_1: { [`${userId}@example.test`]: "viewer" } },
      createdAt: now,
    });

    const res = await hydrateTeam();

    expect(res.team).toBe(1);
    const store = g.__KAI_TEAM_STORE__ as {
      team: { name: string; plan: string; createdAt: number };
      kbAccess: Map<string, string>;
      kbMemberRoles: Map<string, Record<string, string>>;
    };
    expect(store.team.name).toBe("水合团队");
    expect(store.team.plan).toBe("pro");
    expect(store.kbAccess.get("kb_1")).toBe("edit");
    expect(store.kbMemberRoles.get("kb_1")).toEqual({ [userId]: "viewer" });
  });

  it("persistTeamMember 只写有账号的成员（demo 成员跳过），水合时角色小写", async () => {
    const userId = `${PREFIX}_u1`;
    await createUser(userId);
    await persistTeam({ id: TEAM_ID, name: "T", logoInitial: "K", plan: "free", kbAccess: {}, createdAt: Date.now() });

    await persistTeamMember({ id: `${PREFIX}_tm1`, email: `${userId}@example.test`, role: "editor", joinedAt: Date.now() });
    await persistTeamMember({ id: `${PREFIX}_tm2`, email: "ghost@nowhere.test", role: "viewer", joinedAt: Date.now() });

    const rows = await prisma.teamMember.findMany({ where: { teamId: TEAM_ID } });
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("EDITOR");

    const res = await hydrateTeam();
    expect(res.members).toBe(1);
    const store = g.__KAI_TEAM_STORE__ as { members: Map<string, { role: string; status: string; email: string }> };
    const member = store.members.get(`${PREFIX}_tm1`);
    expect(member).toMatchObject({ role: "editor", status: "active", email: `${userId}@example.test` });
  });

  it("persistAuditEntry 进 auditLog 并出现在 hydrateTeam().audit", async () => {
    await persistTeam({ id: TEAM_ID, name: "T", logoInitial: "K", plan: "free", kbAccess: {}, createdAt: Date.now() });
    await persistAuditEntry(
      { id: `${PREFIX}_a1`, actor: "管理员", action: "kb.delete", target: "kb_1", detail: "删库", createdAt: Date.now() },
      TEAM_ID
    );

    const res = await hydrateTeam();

    expect(res.audit).toBe(1);
    const store = g.__KAI_TEAM_STORE__ as { audit: { actor: string; action: string }[] };
    expect(store.audit[0]).toMatchObject({ actor: "管理员", action: "kb.delete" });
  });

  it("persistAuditEvent 写入 hash 链字段", async () => {
    await persistAuditEvent({
      id: `${PREFIX}_se1`,
      actorId: null,
      actor: "system",
      action: "user.login",
      target: "u1",
      detail: "ok",
      ip: "203.0.113.9",
      prevHash: "0",
      hash: "abc",
      createdAt: Date.now(),
    });

    const row = await prisma.securityAudit.findUnique({ where: { id: `${PREFIX}_se1` } });
    expect(row).toMatchObject({ action: "user.login", prevHash: "0", hash: "abc", ip: "203.0.113.9" });
  });

  it("预留席位：只水合未过期的，删除后消失", async () => {
    const wsId = `${PREFIX}_ws1`;
    await persistInviteReservation({ workspaceId: wsId, email: "live@x.test", role: "VIEWER", expiresAt: Date.now() + 3600_000 });
    await persistInviteReservation({ workspaceId: wsId, email: "dead@x.test", role: "VIEWER", expiresAt: Date.now() - 1000 });

    expect(await hydrateInviteReservations()).toBe(1);

    await deleteInviteReservation(wsId, "live@x.test");
    expect(await hydrateInviteReservations()).toBe(0);
  });

  it("deleteTeamMemberFromDb 删已有行；重复删（P2025）不抛", async () => {
    const userId = `${PREFIX}_u2`;
    await createUser(userId);
    await persistTeam({ id: TEAM_ID, name: "T", logoInitial: "K", plan: "free", kbAccess: {}, createdAt: Date.now() });
    await persistTeamMember({ id: `${PREFIX}_tm3`, email: `${userId}@example.test`, role: "editor", joinedAt: Date.now() });

    await deleteTeamMemberFromDb(`${PREFIX}_tm3`);
    expect(await prisma.teamMember.count({ where: { id: `${PREFIX}_tm3` } })).toBe(0);

    await expect(deleteTeamMemberFromDb(`${PREFIX}_tm3`)).resolves.toBe(true);
  });
});

suite("Workspace / Billing 水合", () => {
  it("hydrateWorkspace：DB 行合并进 Map，缺省 brandColor 补 indigo", async () => {
    const wsId = `${PREFIX}_ws2`;
    await prisma.workspace.create({
      data: { id: wsId, name: "水合空间", plan: "pro", ownerId: `${PREFIX}_u3`, members: [`${PREFIX}_u3`] },
    });

    expect(await hydrateWorkspace()).toBeGreaterThanOrEqual(1);

    const store = g.__KAI_WORKSPACE_STORE__ as Map<string, { name: string; plan: string; brandColor: string; memberIds: string[] }>;
    expect(store.get(wsId)).toMatchObject({ name: "水合空间", plan: "pro", brandColor: "indigo", memberIds: [`${PREFIX}_u3`] });
  });

  it("hydrateWorkspace：严格按 DB 行恢复，不保留内存 seed / 旧成员（P1-2）", async () => {
    const store = g.__KAI_WORKSPACE_STORE__ as Map<string, { memberIds?: string[] }>;
    store.set("ws_default", { memberIds: ["usr_stale_seed"] });
    store.set("ws_only_in_memory", { memberIds: ["usr_ghost"] });
    await prisma.workspace.upsert({
      where: { id: "ws_default" },
      update: { members: [] },
      create: { id: "ws_default", name: "默认", ownerId: "usr_owner", members: [] },
    });

    await hydrateWorkspace();

    expect(store.get("ws_default")?.memberIds).toEqual(["usr_owner"]);
    expect(store.has("ws_only_in_memory")).toBe(false);
  });
});

suite("后台集成水合", () => {
  it("hydrateWebhookSubscriptions：行合并进 subs，时间转毫秒", async () => {
    const now = Date.now();
    await prisma.webhookSubscription.create({
      data: {
        id: `${PREFIX}_wh1`,
        userId: `${PREFIX}_u5`,
        workspaceId: "ws_default",
        name: "hook",
        url: "https://hook.example/x",
        secret: "sec",
        events: ["kb.ready"],
        createdAt: new Date(now),
        failures: 3,
        lastError: "HTTP 500",
      },
    });

    expect(await hydrateWebhookSubscriptions()).toBe(1);

    const store = g.__KAI_WEBHOOK_STORE__ as { subs: Map<string, { createdAt: number; failures: number; lastDeliveryAt: number | null }> };
    expect(store.subs.get(`${PREFIX}_wh1`)).toMatchObject({ createdAt: now, failures: 3, lastDeliveryAt: null });
  });

  it("hydrateSystemConfig：有行返回 true 并覆盖配置；无行返回 false", async () => {
    expect(await hydrateSystemConfig()).toBe(false);

    await prisma.systemConfig.create({
      data: { id: 1, defaultModel: "gpt-4.1", required2FARoles: ["ADMIN"], rateLimitPerMin: 120 },
    });

    await expect(hydrateSystemConfig()).resolves.toBe(true);
    const admin = g.__KAI_ADMIN_STORE__ as { config: Record<string, unknown> };
    expect(admin.config).toMatchObject({
      defaultModel: "gpt-4.1",
      rateLimitPerMin: 120,
      required2FARoles: ["ADMIN"],
    });
  });

  it("hydrateKnowledgeGraph：实体/关系进 store 并建 labelIndex", async () => {
    const kbId = `${PREFIX}_kb_g`;
    await prisma.knowledgeEntity.create({
      data: { id: `${PREFIX}_e1`, kbId, label: "张三", type: "person", mentions: 4, docIds: ["d1"] },
    });
    await prisma.knowledgeRelation.create({
      data: { id: `${PREFIX}_r1`, kbId, source: "张三", target: "项目A", type: "works-on", weight: 2, docIds: ["d1"] },
    });

    expect(await hydrateKnowledgeGraph()).toBe(2);

    const store = g.__KAI_GRAPH_STORE__ as {
      entities: Map<string, { label: string; mentions: number }>;
      relations: Map<string, { weight: number }>;
      labelIndex: Map<string, string>;
    };
    expect(store.entities.get(`${PREFIX}_e1`)).toMatchObject({ label: "张三", mentions: 4 });
    expect(store.relations.get(`${PREFIX}_r1`)?.weight).toBe(2);
    expect(store.labelIndex.get(`${kbId}:张三`)).toBe(`${PREFIX}_e1`);
  });

  it("hydrateApiKeys：密钥行合并进 store（哈希在库、明文不落库）", async () => {
    await createUser(`${PREFIX}_u7`); // ApiKey.userId 有外键
    await prisma.apiKey.create({
      data: {
        id: `${PREFIX}_key1`,
        userId: `${PREFIX}_u7`,
        name: "CI 密钥",
        keyHash: `sha256$${PREFIX}deadbeef`,
        prefix: "kai_live_abc",
        scopes: ["read"],
        status: "active",
      },
    });

    expect(await hydrateApiKeys()).toBe(1);

    const store = g.__KAI_APIKEY_STORE__ as { keys: Array<{ name: string; prefix: string; scopes: string[] }> };
    expect(store.keys[0]).toMatchObject({ name: "CI 密钥", prefix: "kai_live_abc", scopes: ["read"] });
  });
});
