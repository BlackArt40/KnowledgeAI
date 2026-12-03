#!/usr/bin/env node
// 历史行盘点（只读）。它原本用来判定 `src/lib` 里「数据相关的兼容分支」能否删除；
// 那些分支已全部退役（2026-11-30），2026-12-01 对唯一在用的库实测两项均为 0：
//
//   - `AgentTask.shareConfig` 为 NULL：P2-3 之前的旧任务，公开报告端点默认 403
//   - `ApiKey.expiresAt` 为 NULL 的 active 行：legacy key 永不返回过期
//
// 保留本脚本只为换环境/接手时快速确认。**退役条件**：所有部署环境两项都为 0 后，
// 连同 `pnpm db:audit-legacy` 与 `AUDIT_DATABASE_URL` 一并删除。
//
// 已退役且不再扫描（2026-11-30，均实测 0 行）：
//   - `auth/store.ts` 旧无盐 SHA-256 密码分支
//   - `apikeys/store.ts` 旧 AES-GCM / 明文 Key 分支
//   - `pnpm db:baseline`（Flyway→Prisma）：唯一带 `flyway_schema_history` 的
//     主机已下线
//
// 用法：
//   pnpm db:audit-legacy                 # 人类可读摘要（无 DB 时 SKIP）
//   pnpm db:audit-legacy --json          # 机器可读
//   AUDIT_DATABASE_URL=postgresql://readonly@host/db pnpm db:audit-legacy

interface Check {
  id: string;
  label: string;
  /** 命中行的人工处置方式（仅在 count > 0 时展示）。 */
  action: string;
  sql: string;
}

const CHECKS: Check[] = [
  {
    id: "never-expiring-api-keys",
    label: "ApiKey.expiresAt 为 NULL 的 active 行（legacy 永不返回过期）",
    action: "安排轮换并为新 Key 设置 expiresAt",
    sql: `select count(*)::int as n from "ApiKey" where "expiresAt" is null and status = 'active'`,
  },
  {
    id: "legacy-agent-share-config",
    // 这些行已在运行时被默认拒绝（公开端点要求 enabled === true）。
    // 计数只用于判断「是否有曾经公开的报告链接会在升级后变成 403」。
    label: "AgentTask.shareConfig 为 NULL 的旧任务（公开报告端点默认 403）",
    action: "确认可停用即可；如需保留，逐条显式写 shareConfig.enabled=true",
    sql: `select count(*)::int as n from "AgentTask" where "shareConfig" is null`,
  },
];

function log(msg: string): void {
  console.log(`[db:audit-legacy] ${msg}`);
}

function sanitize(url: string): string {
  return url.replace(/\/\/[^@]+@/, "//***@");
}

async function main(): Promise<void> {
  const url = process.env.AUDIT_DATABASE_URL || process.env.DATABASE_URL;
  const json = process.argv.includes("--json");
  if (!url) {
    log("SKIP: DATABASE_URL / AUDIT_DATABASE_URL 未配置（本机无数据库时预期如此）");
    return;
  }

  const [{ PrismaClient }, { createPgAdapter }] = await Promise.all([
    import("@prisma/client"),
    import("../../src/lib/db/adapter"),
  ]);
  const prisma = new PrismaClient({ adapter: createPgAdapter(url) });
  try {
    log(`target: ${sanitize(url)}`);
    const results: { id: string; label: string; count: number; action: string }[] = [];
    for (const c of CHECKS) {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(c.sql);
      results.push({ id: c.id, label: c.label, count: rows[0]?.n ?? 0, action: c.action });
    }
    if (json) {
      console.log(JSON.stringify({ checks: results }, null, 2));
      return;
    }

    log("");
    for (const r of results) {
      log(`ℹ ${r.label}: ${r.count}`);
      if (r.count > 0) log(`    处置 -> ${r.action}`);
    }

    // 历史报告链接需要逐条人工确认，不能只看计数。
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

    const total = results.reduce((sum, r) => sum + r.count, 0);
    log(total === 0 ? "\n结论: 两项历史行均为 0，本脚本可在所有环境确认后退役" : `\n结论: 共 ${total} 行历史数据需人工确认`);
    log("注意: 本脚本只查数据库。演示模式（无 DATABASE_URL）的 seed 账号与内存 store 不在扫描范围内。");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`[db:audit-legacy] ERROR: ${(err as Error).message}`);
  process.exit(1);
});

// 静态 import 移除后需要显式标记为模块，否则顶层 function 会落到全局作用域，
// 与其它脚本的 log() 等同名函数冲突（TS2393）。
export {};
