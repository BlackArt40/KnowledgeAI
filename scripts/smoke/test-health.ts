// Acceptance verification (HTTP): health checks & readiness probes.
//   - GET /api/health -> 200 (liveness, independent of dependencies)
//   - GET /api/health/ready -> 200 in demo mode (deps skipped = valid state)
//   - GET /api/health/db -> 200 in demo mode (skipped)
//   - 503 path: a second server instance (production `next start`, because
//     Next dev locks the project dir) with DATABASE_URL/REDIS_URL pointing at
//     dead ports -> /api/health/ready 503 (degraded), /api/health/db 503,
//     while /api/health stays 200 (liveness decoupled from dependencies)
//   - demo-seed boundary: the broken-dependency instance runs in DB mode
//     (DATABASE_URL set), so demo users are NOT seeded; login must not succeed
//     (the 503 alert fan-out itself is covered by readiness.test.ts)
//   - health endpoints are in proxy SKIP_PATHS (rapid probing -> no 429)
// Run: npx tsx scripts/smoke/test-health.ts   (requires `pnpm dev` on :3000;
//       first run builds the production bundle for the broken-env instance)

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveSmokeBase } from "./lib/base-url";
import { DEMO_PASSWORD } from "./lib/demo";
import { demoAuthSecret } from "./lib/demo-env";
import { killTree, assertPortFree } from "./lib/proc";

const BASE = resolveSmokeBase();
const BROKEN_PORT = 3100;
const BROKEN = `http://localhost:${BROKEN_PORT}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function runCmd(cmd: string, args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: process.cwd(), stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
    p.on("error", reject);
  });
}

async function waitFor(base: string, path: string, timeoutMs = 60000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) return true;
    } catch {}
    await sleep(1000);
  }
  return false;
}

async function main() {
  let failures = 0;
  const results: string[] = [];
  function check(name: string, cond: boolean, detail = "") {
    if (cond) results.push(`✅ ${name}`);
    else { results.push(`❌ ${name} ${detail}`); failures++; }
  }

  // ── 0. demo 模式 dev server（:3000，无 DATABASE_URL/REDIS_URL） ──────
  console.log("\n── 0. 前置 ──");
  check("dev server 可达", await waitFor(BASE, "/api/health", 15000));

  // ── 1. 存活探针 ──
  console.log("\n── 1. /api/health（存活） ──");
  const liveness = (await fetch(`${BASE}/api/health`).then((r) => r.json())) as { status?: string; uptimeMs?: number; ts?: number };
  check("200 + status ok", liveness.status === "ok");
  check("uptimeMs 数字", typeof liveness.uptimeMs === "number" && liveness.uptimeMs >= 0);
  check("ts 数字", typeof liveness.ts === "number");

  // ── 2. 就绪探针（demo 模式：依赖 skipped = 合法就绪态） ──
  console.log("\n── 2. /api/health/ready（demo 模式） ──");
  const readyRes = await fetch(`${BASE}/api/health/ready`);
  const ready = (await readyRes.json()) as { status?: string; checks?: Array<{ name: string; status: string }> };
  check("200（demo 模式就绪）", readyRes.status === 200, `status=${readyRes.status}`);
  check("status ok", ready.status === "ok");
  const names = ready.checks?.map((c) => c.name) ?? [];
  check("checks 含 db/redis/llm", names.includes("db") && names.includes("redis") && names.includes("llm"));
  check("demo 模式全 skipped", ready.checks?.every((c) => c.status === "skipped") ?? false, JSON.stringify(ready.checks));

  // ── 3. 数据库探针（demo 模式） ──
  console.log("\n── 3. /api/health/db（demo 模式） ──");
  const dbRes = await fetch(`${BASE}/api/health/db`);
  const dbCheck = (await dbRes.json()) as { check?: { status?: string } };
  check("200（skipped）", dbRes.status === 200, `status=${dbRes.status}`);
  check("check.status ok", dbCheck.check?.status === "skipped", JSON.stringify(dbCheck.check));

  // ── 4. 限流豁免：高频探测无 429 ──
  console.log("\n── 4. SKIP_PATHS 限流豁免 ──");
  let no429 = true;
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`${BASE}/api/health`);
    if (res.status !== 200) { no429 = false; break; }
  }
  check("连续 30 次 /api/health 无 429", no429);

  // ── 5. 503 路径：坏依赖实例（:3100，生产 next start——dev 有目录锁） ──
  console.log(`\n── 5. 依赖不可用 → 503（:${BROKEN_PORT} 坏依赖实例） ──`);
  if (!existsSync(".next/BUILD_ID")) {
    console.log("  无生产构建，先 pnpm build（坏依赖实例需要 next start）...");
    await runCmd("pnpm", ["build"]);
  }
  // A leaked instance from an earlier infra script would answer these probes
  // with a HEALTHY server (200) instead of the intended broken one, so refuse
  // to run rather than assert against the wrong server.
  if (!(await assertPortFree(BROKEN_PORT, console.error))) process.exit(1);
  const brokenServer = spawn("pnpm", ["start"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      // production `next start` refuses to boot without AUTH_SECRET
      AUTH_SECRET: demoAuthSecret(),
      PORT: String(BROKEN_PORT),
      DATABASE_URL: "postgresql://user:pass@127.0.0.1:59999/knowledgeai?connect_timeout=1",
      REDIS_URL: "redis://127.0.0.1:59999",
      OPENAI_API_KEY: "",
    },
    stdio: "ignore",
    detached: true,
  });
  let brokenUp = false;
  try {
    brokenUp = await waitFor(BROKEN, "/api/health", 90000);
    check(`坏依赖实例启动（:${BROKEN_PORT}）`, brokenUp);

    const brokenReady = await fetch(`${BROKEN}/api/health/ready`);
    const brokenReadyData = (await brokenReady.json()) as { status?: string; degraded?: string[]; degradedSince?: number };
    check("就绪探针 503", brokenReady.status === 503, `status=${brokenReady.status}`);
    check("status degraded", brokenReadyData.status === "degraded");
    check("degraded 含 db", brokenReadyData.degraded?.includes("db") === true, JSON.stringify(brokenReadyData.degraded));
    check("degraded 含 redis", brokenReadyData.degraded?.includes("redis") === true, JSON.stringify(brokenReadyData.degraded));
    check("degradedSince 非空", typeof brokenReadyData.degradedSince === "number");

    const brokenDb = await fetch(`${BROKEN}/api/health/db`);
    const brokenDbData = (await brokenDb.json()) as { check?: { status?: string } };
    check("数据库探针 503", brokenDb.status === 503, `status=${brokenDb.status}`);
    check("数据库探针 degraded", brokenDbData.check?.status === "degraded", JSON.stringify(brokenDbData.check));

    const brokenLive = await fetch(`${BROKEN}/api/health`);
    const brokenLiveData = (await brokenLive.json()) as { status?: string };
    check("存活探针仍 200（与依赖解耦）", brokenLive.status === 200 && brokenLiveData.status === "ok", `status=${brokenLive.status}`);

    // ── 6. DB 模式不加载 demo seed（内存 store 为空） ──
    console.log("\n── 6. DB 模式不回退演示账号 ──");
    const login = await fetch(`${BROKEN}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "owner@knowledgeai.dev", password: DEMO_PASSWORD }),
    }).then((r) => r.json()) as { token?: string };
    check("坏依赖实例不加载 demo 用户（无 token）", !login.token, JSON.stringify(login).slice(0, 120));
  } finally {
    // 清理坏依赖实例
    try { killTree(brokenServer); } catch {}
    await sleep(1000);
  }

  // ── 汇总 ──
  console.log(`\n${results.join("\n")}`);
  console.log(`\nHealth acceptance: ${results.length - failures}/${results.length} passed, ${failures} FAILED`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
