// @ts-nocheck

// ---------------------------------------------------------------------------
// Prisma Seed Script - migrates demo data to PostgreSQL.
//
// Usage:
//   pnpm add @prisma/client
//   npx prisma generate
//   npx prisma migrate deploy
//   npx prisma db seed
//
// Or run directly:
//   npx tsx prisma/seed.ts
//
// Creates: 4 demo users, 5 knowledge bases, sample documents,
// subscriptions, and a team - matching the in-memory demo data.
// ---------------------------------------------------------------------------

import { log } from "../src/lib/observability/log";
// PBKDF2（与 src/lib/auth/session.ts 同格式），不再写旧的无盐 SHA-256：
// 否则每个刚 seed 完的库都带着 4 条 legacy 行，`pnpm db:audit-legacy` 的
// 「0 行即可删除旧分支」判据永远达不到。
import { hashPasswordSync as hashPwd } from "../src/lib/auth/password-format";

// The bootstrap `migrate` container mounts ./src as well, so this import is
// available there. pino gives redaction + structured output; the repo-wide
// static scan forbids console.* as a server-side log sink.

// P2-1: demo seed data is centralized under src/lib/seed/ — the DB seed script
// consumes the same user / KB-access records instead of keeping a second copy.
import { DEMO_PASSWORD, DEMO_USERS } from "../src/lib/seed/users";
import { SEED_KB_ACCESS } from "../src/lib/seed/kb-data";

// `plan` 只用于生成 Subscription 演示数据（用户表已无 plan 列）。它必须等于
// 默认工作区 ws_default 的套餐（pro），否则账单页与 /api/auth/me 显示两个档位。
const SEED_USERS = DEMO_USERS.map((u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role.toUpperCase(),
  status: u.status.toUpperCase(),
  plan: u.plan,
}));

// 演示语料（B3）：每库 1-3 篇真实内容文档（数据在 src/lib/seed/prisma-kbs.ts）
import { SEED_KBS } from "../src/lib/seed/prisma-kbs";

async function main() {
  const [{ PrismaClient }, { createPgAdapter }] = await Promise.all([
    import("@prisma/client"),
    import("../src/lib/db/adapter"),
  ]);
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to seed (Prisma 7 no longer reads it implicitly)");
  }
  const prisma = new PrismaClient({ adapter: createPgAdapter(process.env.DATABASE_URL) });

  log.info("[seed] Starting database seeding...");

  // ── Users ──────────────────────────────────────────────────────────────
  for (const u of SEED_USERS) {
    await prisma.user.upsert({
      where: { email: u.email },
      update: {},
      create: {
        id: u.id,
        email: u.email,
        name: u.name,
        passwordHash: hashPwd(DEMO_PASSWORD),
        role: u.role as never,
        status: u.status as never,
        lastLoginAt: null,
      },
    });
    log.info(`[seed] User: ${u.email}`);

    // Subscription：只有付费档位才建订阅行。free 用户（viewer）作为工作区成员
    // 由 defaultSubscription 继承工作区套餐，否则账单页会显示 free 而界面是 pro。
    //
    // update 故意留空：演示环境里通过收银台产生的升级不该被下一次 compose up
    // 覆盖。代价是**已 seed 过的库不会自动收敛**——老库若出现「账单 enterprise /
    // 界面 pro」或 viewer 仍有一条 free 订阅，执行一次
    //   UPDATE "Subscription" SET plan = 'pro'
    //     WHERE "userId" IN ('usr_owner','usr_admin','usr_editor');
    //   DELETE FROM "Subscription" WHERE "userId" = 'usr_viewer';
    if (u.plan !== "free") {
      await prisma.subscription.upsert({
        where: { userId: u.id },
        update: {},
        create: {
          userId: u.id,
          plan: u.plan,
          status: "active",
          periodStart: new Date(Date.now() - 15 * 86400000),
          periodEnd: new Date(Date.now() + 15 * 86400000),
          cancelAtPeriodEnd: false,
        },
      });
    }
  }

  // ── Team ───────────────────────────────────────────────────────────────
  // P2-1: seed explicit per-KB access records keyed by deterministic seed KB
  // ids. Merge missing defaults into existing rows without overwriting values
  // that an admin changed at runtime.
  const owner = SEED_USERS[0];
  const seedKbIdMap = new Map();
  for (const kbSeed of SEED_KBS) {
    const existingKb = await prisma.knowledgeBase.findFirst({
      where: { ownerId: owner.id, name: kbSeed.name },
      select: { id: true },
    });
    seedKbIdMap.set(kbSeed.id, existingKb?.id ?? kbSeed.id);
  }
  const existingTeam = await prisma.team.findUnique({
    where: { id: "team_default" },
    select: { kbAccess: true },
  });
  const existingAccess =
    existingTeam?.kbAccess && typeof existingTeam.kbAccess === "object"
      ? (existingTeam.kbAccess as Record<string, string>)
      : {};
  // Only seed access records for KBs that exist in the Prisma seed data;
  // keys are the actual DB ids (legacy DBs may have reused an old random id).
  const seedAccess = Object.fromEntries(
    Object.entries(SEED_KB_ACCESS)
      .filter(([id]) => seedKbIdMap.has(id))
      .map(([id, access]) => [seedKbIdMap.get(id), access])
  );
  const nextKbAccess = { ...seedAccess, ...existingAccess };
  const team = await prisma.team.upsert({
    where: { id: "team_default" },
    update: { kbAccess: nextKbAccess },
    create: { id: "team_default", name: "KnowledgeAI 团队", kbAccess: nextKbAccess },
  });
  log.info(`[seed] Team: ${team.name}`);

  for (const u of SEED_USERS) {
    await prisma.teamMember.upsert({
      where: { teamId_userId: { teamId: team.id, userId: u.id } },
      update: {},
      create: {
        teamId: team.id,
        userId: u.id,
        role: u.role as never,
      },
    });
  }

  // ── Knowledge Bases ────────────────────────────────────────────────────
  // Bootstrap reruns must be a no-op: deterministic seed ids, and the
  // name/owner lookup above keeps pre-existing (legacy random-id) KBs.
  for (const [i, kbSeed] of SEED_KBS.entries()) {
    const kbId = seedKbIdMap.get(kbSeed.id) ?? kbSeed.id;
    const kb = await prisma.knowledgeBase.upsert({
      where: { id: kbId },
      update: {},
      create: {
        id: kbId,
        name: kbSeed.name,
        description: kbSeed.description,
        desc: kbSeed.description,
        // 历史列：旧行是 Tailwind 类片段，水合时不再读取；新库写空串由前端回退。
        color: "",
        initial: kbSeed.initial,
        ownerId: owner.id,
        teamId: team.id,
        settings: { chunkSize: 500, chunkOverlap: 50, embeddingModel: "text-embedding-3-small", topK: 5 },
      },
    });
    log.info(`[seed] KB: ${kb.name}`);

    // 逐篇幂等入库：id 确定性生成，重跑只补缺，不覆盖已有处理结果。
    // 状态 queued 而非 ready：向量必须由应用侧真实切片 + 嵌入产出，
    // 早前写死 chunks:12 但向量表为空，导致演示问答检索为空。
    for (const [j, docSeed] of kbSeed.docs.entries()) {
      const docId = `doc_seed_${i + 1}_${j + 1}`;
      const content = docSeed.content;
      await prisma.kbDocument.upsert({
        where: { id: docId },
        update: {},
        create: {
          id: docId,
          kbId: kb.id,
          name: docSeed.name,
          size: Buffer.byteLength(content, "utf8"),
          type: docSeed.type,
          status: "queued",
          progress: 0,
          chunks: 0,
          content,
        },
      });
    }
    // 清掉旧版占位文档（内容是一句假的示例文本，检索时会污染答案）
    await prisma.kbDocument
      .deleteMany({ where: { kbId: kb.id, name: `${kbSeed.name}_sample.md` } })
      .catch(() => {});
  }

  // ── Notification Prefs (defaults) ──────────────────────────────────────
  for (const u of SEED_USERS) {
    await prisma.notificationPrefs.upsert({
      where: { userId: u.id },
      update: {},
      create: { userId: u.id },
    });
  }

  log.info("[seed] ✅ Seeding complete!");
  log.info(`[seed] Users: ${SEED_USERS.length}, KBs: ${SEED_KBS.length}, Team: 1`);
  // Demo credential is documented in AGENTS.md (public local-QA cred) - the
  // console shim above has no redaction, so only the email is printed here.
  log.info(`[seed] Demo login: ${SEED_USERS[0].email}`);

  await prisma.$disconnect();
}

main().catch((err) => {
  log.error({ err }, "[seed] ❌ Error");
  process.exit(1);
});
