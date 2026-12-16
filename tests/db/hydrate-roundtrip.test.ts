// 真库回归：写穿（persist*）→ 读回（hydrate/load）的往返契约。
//
// schema.test.ts 已经覆盖「persist 写出的行形状」，这个文件补另一半：**行 → 内存**
// 的反序列化与回源（loadDocFromDb / loadTaskFromDb / loadWebhookFromDb /
// loadOrderFromDb / hydrateNotifications / hydrateConversations /
// hydrateSecurityStates）。这些函数在单测里被 mock-Prisma 覆盖不全，而它们正是
// 重启后「数据还在不在」的唯一保障。
//
// 需要真实 PostgreSQL；未配置 DATABASE_URL 时整组 SKIP（与 smoke 的约定一致）。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

import { createPgAdapter } from "@/lib/db/adapter";
import {
  createEmptyAgentStore,
  createEmptyBillingStore,
  createEmptyChatStore,
  createEmptyKbStore,
  createEmptyNotificationStore,
  createEmptySecurityStore,
  createEmptyWebhookStore,
} from "@/lib/db/store-factories";
import { persistTask } from "@/lib/db/persist/agent";
import { persistOrder } from "@/lib/db/persist/billing";
import { persistConversation, persistMessage } from "@/lib/db/persist/chat";
import { persistNotification, persistWebhookSubscription } from "@/lib/db/persist/integrations";
import { persistKbShare, persistDocShare, persistDoc, persistKb } from "@/lib/db/persist/kb";
import { loadDocFromDb, loadOrderFromDb, loadTaskFromDb, loadWebhookFromDb } from "@/lib/db/hydrate";
import { hydrateConversations, hydrateNotifications } from "@/lib/db/hydrate/feeds";
import { hydrateKb, hydrateSecurityStates } from "@/lib/db/hydrate/identity";
import { hydrateDocShares, hydrateKbShares } from "@/lib/db/hydrate/shares";
import { hydrateFromDb } from "@/lib/db/hydrate";
import { searchBM25, clearBM25Kb } from "@/lib/rag/bm25";
import { getKbEmbeddingSpace, clearKb } from "@/lib/rag/vector-index";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;

process.env.DATABASE_URL = DB_URL ?? "";

const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "") });
const PREFIX = `hyd_${Date.now().toString(36)}`;

type G = Record<string, unknown>;
const g = globalThis as unknown as G;

function kbStore() {
  return g.__KAI_KB_STORE__ as { kbs: Map<string, Record<string, unknown>>; docs: Map<string, Record<string, unknown>> };
}
function agentStore() {
  return g.__KAI_AGENT_STORE__ as { tasks: Map<string, Record<string, unknown>> };
}
function webhookStore() {
  return g.__KAI_WEBHOOK_STORE__ as { subs: Map<string, Record<string, unknown>> };
}
function billingStore() {
  return g.__KAI_BILLING_STORE__ as { orders: Map<string, Record<string, unknown>> };
}
function notifStore() {
  return g.__KAI_NOTIF_STORE__ as { notificationsByUser: Map<string, Record<string, unknown>[]> };
}
function chatStore() {
  return g.__KAI_CHAT_STORE__ as { conversations: Map<string, Record<string, unknown>> };
}

async function createUser(id: string) {
  return prisma.user.create({
    data: { id, email: `${id}@example.test`, name: "水合测试用户", role: "EDITOR", status: "ACTIVE" },
  });
}

beforeAll(async () => {
  if (DB_URL) await prisma.$connect();
});

beforeEach(async () => {
  // 每次用例都从空内存开始，避免上一组残留把断言喂成假绿
  g.__KAI_KB_STORE__ = createEmptyKbStore();
  g.__KAI_AGENT_STORE__ = createEmptyAgentStore();
  g.__KAI_WEBHOOK_STORE__ = createEmptyWebhookStore();
  g.__KAI_BILLING_STORE__ = createEmptyBillingStore();
  g.__KAI_NOTIF_STORE__ = createEmptyNotificationStore();
  g.__KAI_CHAT_STORE__ = createEmptyChatStore();
  g.__KAI_SECURITY_STORE__ = createEmptySecurityStore();
  g.__KAI_KB_SHARE_STORE__ = new Map();
  g.__KAI_DOC_SHARE_STORE__ = new Map();

  if (!DB_URL) return;
  await prisma.message.deleteMany({ where: { conversation: { id: { startsWith: PREFIX } } } });
  await prisma.conversation.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.kbDocument.deleteMany({ where: { kbId: { startsWith: PREFIX } } });
  await prisma.agentTask.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.webhookSubscription.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.notification.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.order.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.userSecurity.deleteMany({ where: { userId: { startsWith: PREFIX } } });
  await prisma.knowledgeBase.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
});

afterAll(async () => {
  if (!DB_URL) return;
  await prisma.message.deleteMany({ where: { conversation: { id: { startsWith: PREFIX } } } });
  await prisma.conversation.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.kbDocument.deleteMany({ where: { kbId: { startsWith: PREFIX } } });
  await prisma.agentTask.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.webhookSubscription.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.notification.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.order.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.userSecurity.deleteMany({ where: { userId: { startsWith: PREFIX } } });
  await prisma.knowledgeBase.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.$disconnect();
});

suite("写穿 → 回源往返", () => {
  it("文档回源时同时补齐 KB，并规范化 access / vectorMissing", async () => {
    const owner = `${PREFIX}_usr_doc`;
    await createUser(owner);
    const kbId = `${PREFIX}_kb_doc`;
    const docId = `${PREFIX}_doc_1`;
    const now = Date.now();

    await persistKb({
      id: kbId,
      name: "回源知识库",
      desc: "d",
      ownerId: owner,
      workspaceId: "ws_default",
      settings: { chunkSize: 256, topK: 7 },
      createdAt: now,
      updatedAt: now,
    });
    await persistDoc({
      id: docId,
      kbId,
      name: "a.md",
      type: "markdown",
      size: 12,
      status: "ready",
      progress: 100,
      chunks: 3,
      content: "正文",
      access: "private",
      vectorMissing: true,
      uploadedAt: now,
    });

    await expect(loadDocFromDb(docId)).resolves.toBe(true);

    const kb = kbStore().kbs.get(kbId);
    expect(kb).toMatchObject({ name: "回源知识库", ownerId: owner, workspaceId: "ws_default" });
    expect((kb?.settings as Record<string, number>).topK).toBe(7);
    expect((kb?.settings as Record<string, number>).chunkSize).toBe(256);

    const doc = kbStore().docs.get(docId);
    expect(doc).toMatchObject({
      id: docId,
      kbId,
      name: "a.md",
      status: "ready",
      chunks: 3,
      access: "private",
      vectorMissing: true,
    });
    expect(doc?.uploadedAt).toBe(now);
  });

  it("非法 access 值不会进入内存（继承 KB）", async () => {
    const owner = `${PREFIX}_usr_bad`;
    await createUser(owner);
    const kbId = `${PREFIX}_kb_bad`;
    const docId = `${PREFIX}_doc_bad`;
    await persistKb({ id: kbId, name: "K", desc: "", ownerId: owner, settings: {}, createdAt: Date.now(), updatedAt: Date.now() });
    // 直接写库，绕过 persistDoc 的字段约束，模拟历史脏数据
    await prisma.kbDocument.create({
      data: { id: docId, kbId, name: "x.md", size: 1, type: "markdown", access: "owner" },
    });

    await expect(loadDocFromDb(docId)).resolves.toBe(true);
    expect(kbStore().docs.get(docId)?.access).toBeUndefined();
  });

  it("任务回源（含 kbId 时连带补 KB）", async () => {
    const owner = `${PREFIX}_usr_task`;
    await createUser(owner);
    const kbId = `${PREFIX}_kb_task`;
    const taskId = `${PREFIX}_task_1`;
    const now = Date.now();
    await persistKb({ id: kbId, name: "任务知识库", desc: "", ownerId: owner, settings: {}, createdAt: now, updatedAt: now });
    await persistTask({
      id: taskId,
      userId: owner,
      topic: "回源主题",
      kbId,
      kbName: "任务知识库",
      outputFormat: "report",
      status: "done",
      report: "# 报告",
      outline: ["背景"],
      citations: [{ n: 1, title: "t" }],
      steps: [],
      durationMs: 99,
      createdAt: now,
      workspaceId: "ws_default",
    });

    await expect(loadTaskFromDb(taskId)).resolves.toBe(true);

    const task = agentStore().tasks.get(taskId);
    expect(task).toMatchObject({ topic: "回源主题", status: "done", report: "# 报告", durationMs: 99 });
    expect(task?.citations).toHaveLength(1);
    expect(kbStore().kbs.has(kbId)).toBe(true);
  });

  it("webhook 订阅回源，时间戳转毫秒", async () => {
    const owner = `${PREFIX}_usr_wh`;
    await createUser(owner);
    const subId = `${PREFIX}_whk_1`;
    const now = Date.now();
    await persistWebhookSubscription({
      id: subId,
      userId: owner,
      workspaceId: "ws_default",
      name: "hook",
      url: "https://hook.example/x",
      secret: "sec",
      events: ["kb.ready"],
      active: true,
      createdAt: now,
      lastDeliveryAt: null,
      failures: 2,
      lastError: "HTTP 500",
    });

    await expect(loadWebhookFromDb(subId)).resolves.toBe(true);

    expect(webhookStore().subs.get(subId)).toMatchObject({
      name: "hook",
      url: "https://hook.example/x",
      active: true,
      failures: 2,
      lastDeliveryAt: null,
    });
  });

  it("订单回源", async () => {
    const owner = `${PREFIX}_usr_order`;
    await createUser(owner);
    const orderId = `${PREFIX}_ord_1`;
    const now = Date.now();
    await persistOrder({ id: orderId, userId: owner, plan: "pro", amount: 4900, method: "alipay", status: "paid", createdAt: now });

    await expect(loadOrderFromDb(orderId)).resolves.toBe(true);

    expect(billingStore().orders.get(orderId)).toMatchObject({
      id: orderId,
      userId: owner,
      plan: "pro",
      amount: 4900,
      status: "paid",
    });
  });

  it("通知批量水合，按用户分组并保留已读状态", async () => {
    const owner = `${PREFIX}_usr_notif`;
    await createUser(owner);
    const now = Date.now();
    await persistNotification({ id: `${PREFIX}_n1`, userId: owner, type: "kbReady", title: "一", body: "b", read: false, createdAt: now - 1000 });
    await persistNotification({ id: `${PREFIX}_n2`, userId: owner, type: "agentDone", title: "二", body: "b", read: true, createdAt: now });

    const count = await hydrateNotifications();

    expect(count).toBeGreaterThanOrEqual(2);
    const list = notifStore().notificationsByUser.get(owner) ?? [];
    expect(list.map((n) => n.title)).toEqual(expect.arrayContaining(["一", "二"]));
    expect(list.find((n) => n.title === "二")?.read).toBe(true);
  });

  it("会话批量水合，连同消息按时间升序", async () => {
    const owner = `${PREFIX}_usr_conv`;
    await createUser(owner);
    const convId = `${PREFIX}_conv_1`;
    const now = Date.now();
    await persistConversation({
      id: convId,
      kbId: `${PREFIX}_kb_conv`,
      title: "回源会话",
      userId: owner,
      createdAt: now - 5000,
      updatedAt: now,
      workspaceId: "ws_default",
      tags: ["a"],
      messages: [],
    });
    // L-5：消息由 persistMessage 逐条写（persistConversation 只 upsert 会话行）
    await persistMessage(convId, { id: `${PREFIX}_m2`, role: "assistant", content: "答", createdAt: now - 3000 });
    await persistMessage(convId, { id: `${PREFIX}_m1`, role: "user", content: "问", createdAt: now - 4000 });

    const count = await hydrateConversations();

    expect(count).toBeGreaterThanOrEqual(1);
    const conv = chatStore().conversations.get(convId);
    expect(conv).toMatchObject({ title: "回源会话", userId: owner, tags: ["a"] });
    const messages = conv?.messages as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]); // 按 createdAt 升序
  });

  it("安全状态水合：解不开的密文退化为 null 而不是抛错", async () => {
    const owner = `${PREFIX}_usr_sec`;
    await createUser(owner);
    await prisma.userSecurity.create({
      data: {
        userId: owner,
        twoFactor: {
          enabled: true,
          method: "app",
          // 形如密文但 GCM 校验必然失败 → decryptOrNull 走 catch 返回 null
          secret: JSON.stringify({ iv: "x", data: "y", tag: "z" }),
          lastUsedStep: 42,
        },
        sessions: [],
        loginHistory: [],
        privacy: { trainingOptIn: true, dataRetentionDays: 30 },
      },
    });

    const count = await hydrateSecurityStates();

    expect(count).toBeGreaterThanOrEqual(1);
    const sec = (g.__KAI_SECURITY_STORE__ as unknown as {
      byUser: Map<string, { twoFactor: { enabled: boolean; secret: string | null; lastUsedStep: number | null }; privacy: { trainingOptIn: boolean; dataRetentionDays: number } }>;
    }).byUser.get(owner);
    expect(sec?.twoFactor.enabled).toBe(true);
    expect(sec?.twoFactor.secret).toBeNull(); // 解不开就当没有，enabled 仍为 true
    expect(sec?.twoFactor.lastUsedStep).toBe(42);
    expect(sec?.privacy).toMatchObject({ trainingOptIn: true, dataRetentionDays: 30 });
  });

  it("实体不存在时回源返回 false，且不污染内存", async () => {
    await expect(loadDocFromDb(`${PREFIX}_missing_doc`)).resolves.toBe(false);
    await expect(loadTaskFromDb(`${PREFIX}_missing_task`)).resolves.toBe(false);
    await expect(loadWebhookFromDb(`${PREFIX}_missing_wh`)).resolves.toBe(false);
    await expect(loadOrderFromDb(`${PREFIX}_missing_ord`)).resolves.toBe(false);
    expect(kbStore().docs.size).toBe(0);
  });

  it("KB 展示字段 / OCC 版本 / 分享链接在真库往返（第 2 批·数据正确性）", async () => {
    const owner = `${PREFIX}_usr_kbfields`;
    await createUser(owner);
    const kbId = `${PREFIX}_kb_fields`;
    const docId = `${PREFIX}_doc_fields`;
    const now = Date.now();

    await persistKb({
      id: kbId,
      name: "分享知识库",
      desc: "描述文本",
      color: "#6366f1",
      initial: "分",
      ownerId: owner,
      workspaceId: "ws_default",
      settings: { chunkSize: 300, chunkOverlap: 30, embeddingModel: "bge-m3", topK: 6, graphRag: false },
      version: 4,
      createdAt: now,
      updatedAt: now,
    });
    await persistDoc({
      id: docId,
      kbId,
      name: "s.md",
      type: "markdown",
      size: 1,
      status: "ready",
      progress: 100,
      chunks: 0,
      uploadedAt: now,
    });

    // 列确实存在并写入了（desc 死列已删 → 只有 description）
    const row = await prisma.knowledgeBase.findUnique({ where: { id: kbId } });
    expect(row).toMatchObject({ color: "#6366f1", initial: "分", version: 4 });
    expect((row?.settings as Record<string, unknown>).graphRag).toBe(false);

    // 行 → 内存（重启水合）
    g.__KAI_KB_STORE__ = createEmptyKbStore();
    hydrateKb(row!);
    const kb = kbStore().kbs.get(kbId) as Record<string, unknown>;
    expect(kb).toMatchObject({ color: "#6366f1", initial: "分", version: 4, desc: "描述文本" });
    expect((kb.settings as Record<string, unknown>).graphRag).toBe(false);

    // 分享链接：写入 → 水合 → 同库替换只保留一行
    await persistKbShare({
      token: `${PREFIX}_ks1`, kbId, createdBy: owner, createdAt: now,
      expiresAt: now + 60_000, maxViews: 5, views: 2,
    });
    await persistDocShare({
      token: `${PREFIX}_ds1`, docId, createdBy: owner, createdAt: now,
      passwordHash: "pbkdf2-sha256$1$c2FsdA==$aGFzaA==", views: 1,
    });
    await hydrateKbShares();
    await hydrateDocShares();
    const kbShareStore = g.__KAI_KB_SHARE_STORE__ as Map<string, Record<string, unknown>>;
    const docShareStore = g.__KAI_DOC_SHARE_STORE__ as Map<string, Record<string, unknown>>;
    expect(kbShareStore.get(`${PREFIX}_ks1`)).toMatchObject({ kbId, views: 2, maxViews: 5, createdBy: owner });
    expect(docShareStore.get(`${PREFIX}_ds1`)).toMatchObject({ docId, views: 1 });

    await persistKbShare({ token: `${PREFIX}_ks2`, kbId, createdBy: owner, createdAt: now, views: 0 });
    await expect(prisma.kbShare.count({ where: { kbId } })).resolves.toBe(1);

    // 级联：删 KB 带走 KB 分享链接与它下面文档的分享链接
    await prisma.knowledgeBase.delete({ where: { id: kbId } });
    await expect(prisma.kbShare.count({ where: { kbId } })).resolves.toBe(0);
    await expect(prisma.docShare.count({ where: { docId } })).resolves.toBe(0);
  });
});

suite("hydrate → 检索索引重建（C1：2026-12-11 不变量审计）", () => {
  it("hydrateFromDb 后 ready 文档的 BM25 索引可用，空间记录恢复", async () => {
    const owner = `${PREFIX}_usr_reidx`;
    await createUser(owner);
    const kbId = `${PREFIX}_kb_reidx`;
    const docId = `${PREFIX}_doc_reidx`;
    const now = Date.now();
    await persistKb({
      id: kbId, name: "重建索引知识库", desc: "", ownerId: owner,
      workspaceId: "ws_default",
      settings: { chunkSize: 256, chunkOverlap: 32, topK: 5 },
      createdAt: now, updatedAt: now,
    });
    await persistDoc({
      id: docId, kbId, name: "reindex.md", type: "markdown", size: 40,
      status: "ready", progress: 100, chunks: 1,
      content: "量子计算的纠错码原理与表面码", uploadedAt: now,
    });

    // 与冷启动等价：清空 RAG globalThis 状态与水合标志后跑完整 hydrate
    const g = globalThis as unknown as Record<string, unknown>;
    delete g.__KAI_BM25__;
    delete g.__KAI_BM25_DOCS__;
    delete g.__KAI_VS__;
    delete g.__KAI_KB_EMBED_SPACE__;
    delete g.__KAI_HYDRATE_STATE__;
    try {
      await hydrateFromDb();

      expect(searchBM25(kbId, "量子 纠错", 5).length).toBeGreaterThan(0);
      // 单测环境无 API key（本地 embedding 免费）→ 向量与空间记录一并恢复
      expect(getKbEmbeddingSpace(kbId)).toBeDefined();
    } finally {
      clearKb(kbId);
      clearBM25Kb(kbId);
      delete g.__KAI_HYDRATE_STATE__;
    }
  });
});
