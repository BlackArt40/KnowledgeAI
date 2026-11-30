#!/usr/bin/env node
// Legacy-row audit (read-only). Originally it decided whether the data-dependent
// compat branches in `src/lib` could be removed; those branches are gone now
// (audited 2026-11-30 against the demo DB: 0 legacy rows of each kind), so what
// remains is the historical-row *inventory*:
//
//   - `AgentTask.shareConfig` is NULL on pre-P2-3 rows; the public report
//     endpoint default-denies them (403) instead of treating them as public
//   - `ApiKey.expiresAt` NULL on active rows: legacy keys never expired
//
// Retired (2026-11-30, both measured at 0 rows):
//   - `auth/store.ts` legacy unsalted-SHA-256 password branch
//   - `apikeys/store.ts` legacy AES-GCM / plaintext key branch
//   - `pnpm db:baseline` (Flyway -> Prisma): the only host that still had a
//     `flyway_schema_history` database was decommissioned (confirmed 2026-11-30)
//
// These questions cannot be judged from the repo — only from the data. This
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

function log(msg: string): void {
  console.log(`[db:audit-legacy] ${msg}`);
}

function sanitize(url: string): string {
  return url.replace(/\/\/[^@]+@/, "//***@");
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
    if (json) {
      console.log(JSON.stringify({ checks: results }, null, 2));
      return;
    }

    log("");
    for (const r of results) {
      const icon = !r.blocking ? "ℹ" : r.count === 0 ? "✔" : "✖";
      const verdict = !r.blocking ? "信息项，不影响删除判定" : r.count === 0 ? "0 行，可删除对应兼容分支" : `${r.count} 行，先迁移/轮换`;
      log(`${icon} ${r.label}: ${r.count}`);
      log(`    ${verdict} -> ${r.unlocks}`);
    }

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
        ? "\n结论: 数据侧没有阻塞项；旧格式兼容分支已于 2026-11-30 全部退役，剩下的是信息项"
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
