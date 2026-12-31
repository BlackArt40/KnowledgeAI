// Production demo-seed guards (P0-9).
//
// Two independent layers protect production deployments from the well-known
// `password123` demo accounts (including `owner@knowledgeai.dev`):
//   1. assertSeedScriptAllowed: blocks `prisma/seed.ts` itself under
//      NODE_ENV=production unless BOTH SEED_DEMO=true and
//      ALLOW_PRODUCTION_DEMO_SEED=true are explicitly set (local dev/test
//      runs directly via `npx tsx prisma/seed.ts` without extra flags).
//   2. assertNoProductionDemoUsers: at production web boot
//      (instrumentation-node.ts), when DATABASE_URL is configured, queries the
//      User table for the known demo email set. If any exists and the operator
//      has not explicitly set ALLOW_DEMO_USERS_IN_PRODUCTION=true, throws to
//      refuse startup. Query/connection failures only log a warning and do
//      NOT block boot (a clean, unmigrated or temporarily unreachable DB must
//      not be falsely treated as "seeded demo accounts found").

import { DEMO_USERS } from "@/lib/seed/users";
import { log } from "@/lib/observability/log";

const DEMO_EMAILS = DEMO_USERS.map((u) => u.email);

export function assertSeedScriptAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== "production") return;
  if (env.SEED_DEMO === "true" && env.ALLOW_PRODUCTION_DEMO_SEED === "true") return;
  throw new Error(
    "[seed] 拒绝在 NODE_ENV=production 下写入已知密码的演示账号。" +
      "确认风险后须同时设置 SEED_DEMO=true 与 ALLOW_PRODUCTION_DEMO_SEED=true。"
  );
}

let demoUsersCheckPromise: Promise<void> | null = null;

async function runDemoUsersCheck(): Promise<void> {
  const { getDb, isDbEnabled } = await import("@/lib/db/prisma");
  if (!isDbEnabled()) return;
  const db = await getDb();
  if (!db) return;

  let foundEmail: string | null = null;
  try {
    const found = await db.user.findFirst({
      where: { email: { in: DEMO_EMAILS } },
      select: { email: true },
    });
    foundEmail = found?.email ?? null;
  } catch (err) {
    log.warn(
      { err },
      "[seed-guard] 演示账号启动检查查询失败（DB 暂不可达或表未就绪），本次不做阻断"
    );
    return;
  }

  if (foundEmail) {
    log.error({ email: foundEmail }, "[seed-guard] 生产数据库存在演示账号，拒绝启动");
    throw new Error(
      `[seed-guard] 生产数据库检测到已知演示账号（${foundEmail}，公开密码 password123），拒绝启动。` +
        "请删除或禁用演示账号；确需保留时必须显式设置 ALLOW_DEMO_USERS_IN_PRODUCTION=true。"
    );
  }
}

/** Cached per-process assertion called from the Node instrumentation hook. */
export function assertNoProductionDemoUsers(): Promise<void> {
  if (process.env.NODE_ENV !== "production") return Promise.resolve();
  if (process.env.ALLOW_DEMO_USERS_IN_PRODUCTION === "true") return Promise.resolve();
  if (!demoUsersCheckPromise) demoUsersCheckPromise = runDemoUsersCheck();
  return demoUsersCheckPromise;
}
