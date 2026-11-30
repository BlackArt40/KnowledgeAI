#!/usr/bin/env node
// Legacy-row audit (read-only). Decides whether the data-dependent compat
// branches in `src/lib` can be removed.
//
// Why: several code paths exist only to keep pre-migration rows working:
//   - `auth/store.ts`  `passwordMatches()` accepts unsalted SHA-256 next to
//     PBKDF2. Only pre-P3-4 rows need it: since 2026-11-30 both `prisma/seed.ts`
//     and the in-memory demo seed write PBKDF2 (`auth/password-format.ts`), so
//     the branch is removable once this count reaches 0.
//   - `apikeys/store.ts` accepts legacy AES-GCM ciphertext and pre-P3-4
//     plaintext next to `sha256$<hex>`
//   - `AgentTask.shareConfig` is NULL on pre-P2-3 rows; the public report
//     endpoint default-denies them (403) instead of treating them as public
//   - `pnpm db:baseline` (Flyway -> Prisma) is only needed while some deployed
//     database still has `flyway_schema_history`
//
// Those branches cannot be judged from the repo — only from the data. This
// script answers with counts and never writes.
//
// Usage:
//   pnpm db:audit-legacy                 # human summary (SKIP without a DB)
//   pnpm db:audit-legacy --json          # machine-readable
//   BASELINE_DATABASE_URL=postgresql://readonly@host/db pnpm db:audit-legacy
import { PrismaClient } from "@prisma/client";

interface Check {
  id: string;
  label: string;
  /** What becomes safe once this returns 0. */
  unlocks: string;
  sql: string;
  blocking: boolean;
}

const CHECKS: Check[] = [
  {
    id: "legacy-password-hash",
    label: "User.passwordHash 存在且不是 pbkdf2$ 前缀（旧无盐 SHA-256）",
    unlocks: "删除 auth/store.ts 的 legacyHash/passwordMatches 旧分支（seed 与演示账号已改用 PBKDF2，新库不再产生旧格式行）",
    sql: `select count(*)::int as n from "User" where "passwordHash" is not null and "passwordHash" not like 'pbkdf2$%'`,
    blocking: true,
  },
  {
    id: "legacy-api-key",
    label: "ApiKey.keyHash 不是 sha256$ 前缀（AES 密文或 pre-P3-4 明文）",
    unlocks: "删除 apikeys/store.ts 的 AES/明文校验分支与 db/persist/apikey.ts 的旧前缀注释",
    sql: `select count(*)::int as n from "ApiKey" where "keyHash" not like 'sha256$%'`,
    blocking: true,
  },
  {
    id: "never-expiring-api-keys",
    label: "ApiKey.expiresAt 为 NULL 的 active 行（legacy 永不返回过期）",
    unlocks: "信息项：可安排轮换回填，不阻塞任何删除",
    sql: `select count(*)::int as n from "ApiKey" where "expiresAt" is null and status = 'active'`,
    blocking: false,
  },
  {
    id: "legacy-agent-share-config",
    // Informational: these rows are already default-denied at runtime (the
    // public endpoint requires `enabled === true`). The count tells a release
    // owner whether any previously public report link will start returning 403.
    label: "AgentTask.shareConfig 为 NULL 的旧任务（公开报告端点默认 403）",
    unlocks: "信息项：确认这些历史分享链接可以停用即可，无需数据迁移；如需保留，逐条显式写 shareConfig.enabled=true",
    sql: `select count(*)::int as n from "AgentTask" where "shareConfig" is null`,
    blocking: false,
  },
];

interface FlywayState {
  present: boolean;
  rows: number | null;
}

function log(msg: string): void {
  console.log(`[db:audit-legacy] ${msg}`);
}

function sanitize(url: string): string {
  return url.replace(/\/\/[^@]+@/, "//***@");
}

async function flywayState(prisma: PrismaClient): Promise<FlywayState> {
  const rows = await prisma.$queryRawUnsafe<{ present: boolean }[]>(
    `select to_regclass('flyway_schema_history') is not null as present`
  );
  if (!rows[0]?.present) return { present: false, rows: null };
  const count = await prisma.$queryRawUnsafe<{ n: number }[]>(`select count(*)::int as n from flyway_schema_history`);
  return { present: true, rows: count[0]?.n ?? 0 };
}

async function main(): Promise<void> {
  const url = process.env.BASELINE_DATABASE_URL || process.env.DATABASE_URL;
  const json = process.argv.includes("--json");
  if (!url) {
    log("SKIP: DATABASE_URL / BASELINE_DATABASE_URL 未配置（本机无数据库时预期如此）");
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url } } });
  try {
    log(`target: ${sanitize(url)}`);
    const results: { id: string; label: string; count: number; unlocks: string; blocking: boolean }[] = [];
    for (const c of CHECKS) {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(c.sql);
      results.push({ id: c.id, label: c.label, count: rows[0]?.n ?? 0, unlocks: c.unlocks, blocking: c.blocking });
    }
    const flyway = await flywayState(prisma);

    if (json) {
      console.log(JSON.stringify({ flyway, checks: results }, null, 2));
      return;
    }

    log("");
    for (const r of results) {
      const icon = !r.blocking ? "ℹ" : r.count === 0 ? "✔" : "✖";
      const verdict = !r.blocking ? "信息项，不影响删除判定" : r.count === 0 ? "0 行，可删除对应兼容分支" : `${r.count} 行，先迁移/轮换`;
      log(`${icon} ${r.label}: ${r.count}`);
      log(`    ${verdict} -> ${r.unlocks}`);
    }
    log("");
    log(
      flyway.present
        ? `flyway_schema_history: 存在（${flyway.rows ?? "?"} 行）——db:baseline 仍需要，先走 migration-baseline.md 的收编流程`
        : "flyway_schema_history: 不存在——本库不需要 Flyway 基线；所有已部署库都如此时 db:baseline 可退役"
    );

    // Legacy report links need a human decision per row, not just a count.
    const legacyShare = results.find((r) => r.id === "legacy-agent-share-config");
    if (legacyShare && legacyShare.count > 0) {
      const rows = await prisma.$queryRawUnsafe<
        { id: string; userId: string; workspaceId: string | null; status: string; createdAt: Date }[]
      >(
        `select id, "userId", "workspaceId", status, "createdAt" from "AgentTask" where "shareConfig" is null order by "createdAt" desc limit 100`
      );
      log("");
      log(`shareConfig 为 NULL 的历史任务 ${legacyShare.count} 条，下列 ${rows.length} 条供人工确认：`);
      for (const r of rows) {
        log(
          `  - ${r.id} | user=${r.userId} | workspace=${r.workspaceId ?? "ws_default"} | status=${r.status} | created=${r.createdAt.toISOString()}`
        );
      }
      if (legacyShare.count > rows.length) log(`  ... 另有 ${legacyShare.count - rows.length} 条未列出`);
    }

    log("");
    log(
      "附注: API Key 调用不落库。发布前用 Loki/结构化日志检查 dimension=apikey 的调用分布；/api/v1/* 前缀已合并进 /api/*，旧客户端会得到 404。"
    );

    const blocking = results.filter((r) => r.blocking && r.count > 0);
    log(
      blocking.length === 0
        ? "\n结论: 数据侧没有阻塞项——旧格式兼容分支可以逐个删除（每次删完再跑一遍本脚本）"
        : `\n结论: ${blocking.length} 项仍有历史行，先迁移数据再删代码`
    );
    log("注意: 本脚本只查数据库。演示模式（无 DATABASE_URL）的 seed 账号与内存 store 不在扫描范围内。");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`[db:audit-legacy] ERROR: ${(err as Error).message}`);
  process.exit(1);
});
