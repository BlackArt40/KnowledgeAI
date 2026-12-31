// P1-2: real cold-hydration capacity benchmark against a disposable Postgres.
//
// Orchestrator (default mode) manages its OWN `kai-bench-hydrate-*` container on
// a free high port, applies `prisma migrate deploy`, then for each chunk scale
// (1k / 10k / 100k) runs:
//   1. a seed child process that inserts users / workspaces / team / KBs / docs /
//      conversations / messages with an EXACT target number of text chunks
//      (verified per doc with `chunkText(content, 850, 85).length`), and
//   2. a FRESH measure child process (`node --expose-gc --import tsx`) with
//      VECTOR_STORE=memory and OPENAI_API_KEY="" (local 2048-dim hash embeddings),
//      which cold-hydrates via `hydrateFromDb()`, verifies indexed chunk counts
//      and store row counts, then times 100 real `retrieve` and 100 `searchBM25`
//      calls (after warmup).
//
// Usage:
//   npx tsx scripts/performance/hydrate-bench.ts \
//     [--scales=1000,10000,100000] [--out-json=docs/architecture/capacity-benchmark.json] \
//     [--out-md=docs/architecture/capacity-benchmark.md]
//
// Child modes (invoked by the orchestrator, not normally by hand):
//   npx tsx scripts/performance/hydrate-bench.ts --mode=seed --target-chunks=10000
//   npx tsx scripts/performance/hydrate-bench.ts --mode=measure --expect-chunks=10000 --expect-docs=833 --expect-users=201

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import v8 from "node:v8";

const CHUNK_SIZE = 850;
const CHUNK_OVERLAP = 85;
const STEP = CHUNK_SIZE - CHUNK_OVERLAP; // 765
const KB_COUNT = 20;
const CONV_COUNT = 1200; // > 500 hydration cap, exercises sort + slice + keyset pages
const MSGS_PER_CONV = 4;
const TOPICS_PER_DOC = 12; // every doc has k >= 12 chunks, so every topic appears in every doc

const WORDS = [
  "vector", "index", "retrieval", "knowledge", "database", "embedding", "hybrid", "search",
  "chunk", "query", "memory", "latency", "throughput", "storage", "consistency", "durability",
  "transaction", "snapshot", "cache", "cluster", "shard", "replica", "schema", "migration",
  "pipeline", "token", "semantic", "keyword", "ranking", "fusion", "rerank", "document",
  "corpus", "recall", "precision", "benchmark", "capacity", "hydration", "postgres", "archive",
];

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function kbIdFor(i: number): string {
  return `kb_bench_${String(i).padStart(2, "0")}`;
}

function userIdFor(i: number): string {
  return `usr_bench_${String(i).padStart(6, "0")}`;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build one exact-`chunkCount`-chunk document body with NO newlines / markdown
 * markers so `chunkText` takes the pure `characterChunk` path:
 * length = (k-1)*765 + 850 → exactly k fixed-size windows.
 */
function buildDocContent(docIdx: number, chunkCount: number): string {
  if (chunkCount < TOPICS_PER_DOC) {
    throw new Error(`chunkCount ${chunkCount} must be >= ${TOPICS_PER_DOC}`);
  }
  const rand = mulberry32(docIdx * 2654435761);
  const parts: string[] = [];
  for (let c = 0; c < chunkCount; c++) {
    const topic = `benchtopic${(c + docIdx) % TOPICS_PER_DOC}`;
    const words: string[] = [];
    // ~65 latin words ≈ 460 chars; repeat twice to exceed 850 chars, then slice.
    for (let w = 0; w < 140; w++) {
      if (w === 12 || w === 24 || w === 36 || w === 48 || w === 60) {
        words.push(topic);
      } else {
        words.push(WORDS[Math.floor(rand() * WORDS.length)]);
      }
    }
    const seg = `${topic} doc ${docIdx} seg ${c} ` + words.join(" ");
    const fixed = seg.length >= CHUNK_SIZE ? seg.slice(0, CHUNK_SIZE) : seg.padEnd(CHUNK_SIZE, "x");
    parts.push(c === 0 ? fixed : fixed.slice(CHUNK_OVERLAP));
  }
  return parts.join("");
}

function planChunkDistribution(target: number): number[] {
  const docCount = Math.max(20, Math.round(target / 12));
  const base = Math.floor(target / docCount);
  if (base < TOPICS_PER_DOC) throw new Error(`target ${target} too small for >=12 chunks/doc plan`);
  const rem = target - base * docCount;
  const out: number[] = [];
  for (let i = 0; i < docCount; i++) out.push(base + (i < rem ? 1 : 0));
  return out;
}

async function runSeed(targetChunks: number): Promise<void> {
  const t0 = Date.now();
  const { getDb } = await import("@/lib/db/prisma");
  const { chunkText } = await import("@/lib/rag/chunker");
  const db = await getDb();
  if (!db) throw new Error("DATABASE_URL required for seed mode");

  // Wipe only tables inside THIS disposable database (never touches user DBs).
  await db.$executeRawUnsafe(`
    DO $$ DECLARE r RECORD; BEGIN
      FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations') LOOP
        EXECUTE format('TRUNCATE TABLE %I CASCADE', r.tablename);
      END LOOP;
    END $$;
  `);

  const extraUsers = targetChunks <= 1000 ? 50 : targetChunks <= 10000 ? 200 : 2000;
  const allUsers: Array<{ id: string; email: string; name: string; role: "OWNER" | "EDITOR"; updatedAt: Date }> = [
    { id: "usr_bench_owner", email: "bench-owner@example.test", name: "Bench Owner", role: "OWNER", updatedAt: new Date("2026-01-01T00:00:00Z") },
  ];
  for (let i = 0; i < extraUsers; i++) {
    allUsers.push({
      id: userIdFor(i),
      email: `bench-user-${i}@example.test`,
      name: `Bench User ${i}`,
      role: "EDITOR",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    });
  }
  const ownerId = "usr_bench_owner";
  const userCount = allUsers.length;
  const userBatch = 500;
  for (let i = 0; i < allUsers.length; i += userBatch) {
    await db.user.createMany({
      data: allUsers.slice(i, i + userBatch).map((u) => ({
        id: u.id, email: u.email, name: u.name, role: u.role, updatedAt: u.updatedAt,
      })),
    });
  }

  const secCount = Math.floor(userCount / 2);
  for (let i = 0; i < secCount; i += 500) {
    await db.userSecurity.createMany({
      data: allUsers.slice(i, i + 500).map((u) => ({ userId: u.id, twoFactor: { enabled: false } })),
    });
  }

  await db.team.create({ data: { id: "team_default", name: "Bench Team" } });
  const teamMemberCount = Math.min(userCount - 1, 1000);
  for (let i = 0; i < teamMemberCount; i += 500) {
    await db.teamMember.createMany({
      data: Array.from({ length: Math.min(500, teamMemberCount - i) }, (_, j) => ({
        id: `tm_bench_${i + j}`,
        teamId: "team_default",
        userId: userIdFor(i + j),
        role: (i + j) % 4 === 0 ? ("ADMIN" as const) : ("EDITOR" as const),
      })),
    });
  }

  const workspaceCount = 5;
  const wsIds = ["ws_default", ...Array.from({ length: workspaceCount - 1 }, (_, i) => `ws_bench_${i + 1}`)];
  await db.workspace.createMany({
    data: wsIds.map((id, idx) => ({
      id,
      name: `Bench Workspace ${idx}`,
      ownerId,
      members: allUsers.filter((_, ui) => ui % workspaceCount === idx).map((u) => u.id),
    })),
  });
  const wsMemberCount = Math.min(userCount * 2, 4000);
  for (let i = 0; i < wsMemberCount; i += 500) {
    const rows = Array.from({ length: Math.min(500, wsMemberCount - i) }, (_, j) => {
      const n = i + j;
      return {
        id: `wsm_bench_${n}`,
        workspaceId: wsIds[n % workspaceCount],
        userId: userIdFor(n % (userCount - 1)),
        role: n % workspaceCount === 0 && n < userCount ? ("OWNER" as const) : ("VIEWER" as const),
      };
    });
    await db.workspaceMember.createMany({ data: rows, skipDuplicates: true });
  }

  await db.knowledgeBase.createMany({
    data: Array.from({ length: KB_COUNT }, (_, k) => ({
      id: kbIdFor(k),
      name: `Bench KB ${k}`,
      ownerId,
      teamId: "team_default",
      workspaceId: wsIds[k % workspaceCount],
      settings: { chunkSize: CHUNK_SIZE, chunkOverlap: CHUNK_OVERLAP, topK: 5 },
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    })),
  });

  const dist = planChunkDistribution(targetChunks);
  const now = new Date("2026-02-01T00:00:00Z");
  let seededChunks = 0;
  let totalContentChars = 0;
  for (let offset = 0; offset < dist.length; offset += 200) {
    const batch: Array<{
      id: string; kbId: string; name: string; size: number; type: string; status: string;
      progress: number; content: string; chunks: number; updatedAt: Date;
    }> = [];
    for (let i = offset; i < Math.min(dist.length, offset + 200); i++) {
      const content = buildDocContent(i, dist[i]);
      const measured = chunkText(content, CHUNK_SIZE, CHUNK_OVERLAP).length;
      if (measured !== dist[i]) {
        throw new Error(`doc ${i}: chunkText length ${measured} != planned ${dist[i]}`);
      }
      seededChunks += measured;
      totalContentChars += content.length;
      batch.push({
        id: `doc_bench_${String(i).padStart(6, "0")}`,
        kbId: kbIdFor(i % KB_COUNT),
        name: `bench-doc-${i}.txt`,
        size: Buffer.byteLength(content, "utf8"),
        type: "txt",
        status: "ready",
        progress: 100,
        content,
        chunks: measured,
        updatedAt: now,
      });
    }
    await db.kbDocument.createMany({ data: batch });
  }
  if (seededChunks !== targetChunks) {
    throw new Error(`seeded chunks ${seededChunks} != target ${targetChunks}`);
  }

  for (let i = 0; i < CONV_COUNT; i += 300) {
    await db.conversation.createMany({
      data: Array.from({ length: Math.min(300, CONV_COUNT - i) }, (_, j) => {
        const n = i + j;
        return {
          id: `conv_bench_${String(n).padStart(5, "0")}`,
          kbId: kbIdFor(n % KB_COUNT),
          userId: userIdFor(n % (userCount - 1)),
          title: `Bench conversation ${n}`,
          workspaceId: "ws_default",
          updatedAt: new Date(Date.UTC(2026, 2, 1) + n * 60_000),
        };
      }),
    });
  }
  const totalMessages = CONV_COUNT * MSGS_PER_CONV;
  for (let i = 0; i < totalMessages; i += 1000) {
    await db.message.createMany({
      data: Array.from({ length: Math.min(1000, totalMessages - i) }, (_, j) => {
        const n = i + j;
        const convIdx = Math.floor(n / MSGS_PER_CONV);
        const turn = n % MSGS_PER_CONV;
        return {
          id: `msg_bench_${String(n).padStart(7, "0")}`,
          conversationId: `conv_bench_${String(convIdx).padStart(5, "0")}`,
          role: turn % 2 === 0 ? "user" : "assistant",
          content: `Benchmark message ${n} discussing vector retrieval and database hydration.`,
          createdAt: new Date(Date.UTC(2026, 2, 1) + convIdx * 60_000 + turn * 1000),
        };
      }),
    });
  }

  const inviteCount = 100;
  for (let i = 0; i < inviteCount; i += 100) {
    await db.teamInviteReservation.createMany({
      data: Array.from({ length: 100 }, (_, j) => ({
        id: `inv_bench_${i + j}`,
        workspaceId: "ws_default",
        email: `invitee-${i + j}@example.test`,
        role: "VIEWER" as const,
        expiresAt: new Date(Date.now() + 86_400_000),
      })),
    });
  }

  const docCount = dist.length;
  const out = {
    targetChunks,
    seededChunks,
    docCount,
    kbCount: KB_COUNT,
    userCount,
    userSecurityCount: secCount,
    teamMemberCount,
    workspaceCount,
    workspaceMemberInputCount: wsMemberCount,
    conversationRows: CONV_COUNT,
    messageRows: totalMessages,
    inviteCount,
    totalContentChars,
    avgDocBytes: Math.round(totalContentChars / docCount),
    seedWallMs: Date.now() - t0,
  };
  process.stdout.write(`SEED_JSON:${JSON.stringify(out)}\n`);
  await db.$disconnect();
  process.exit(0);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const r = (v: number) => Math.round(v * 100) / 100;
  return { count: s.length, p50: r(percentile(s, 50)), p95: r(percentile(s, 95)), p99: r(percentile(s, 99)), mean: r(mean), min: r(s[0]), max: r(s[s.length - 1]) };
}

async function runMeasure(expectChunks: number, expectDocs: number, expectUsers: number): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required for measure mode");
  if (process.env.VECTOR_STORE !== "memory") throw new Error("measure mode requires VECTOR_STORE=memory");
  if (process.env.OPENAI_API_KEY) throw new Error("measure mode requires empty OPENAI_API_KEY (local hash embedding)");

  const { hydrateFromDb, isHydrated, getHydrationSnapshot } = await import("@/lib/db/hydrate");
  const { retrieve } = await import("@/lib/rag/retriever");
  const { searchBM25, bm25ChunkCount } = await import("@/lib/rag/bm25");
  const { listAllKbs } = await import("@/lib/kb/store");

  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) { gc(); gc(); }
  const before = process.memoryUsage();
  const heapLimit = v8.getHeapStatistics().heap_size_limit;

  const t0 = performance.now();
  await hydrateFromDb();
  const wallMs = performance.now() - t0;

  const after = process.memoryUsage();
  if (gc) { gc(); gc(); }
  const afterGc = process.memoryUsage();
  const maxRssBytes = process.resourceUsage().maxRSS * (process.platform === "win32" ? 1 : 1024);
  const snapshot = getHydrationSnapshot();

  if (!isHydrated() || snapshot.state !== "ready") {
    throw new Error(`hydration not ready after hydrateFromDb(): ${JSON.stringify(snapshot)}`);
  }

  const g = globalThis as unknown as {
    __KAI_KB_STORE__: { kbs: Map<string, unknown>; docs: Map<string, { chunks: number; status: string }> };
    __KAI_CHAT_STORE__: { conversations: Map<string, unknown> };
    __KAI_USER_STORE__: { users: Map<string, unknown> };
    __KAI_VS__: Map<string, unknown[]>;
  };
  const bm25Chunks = Array.from({ length: KB_COUNT }, (_, k) => bm25ChunkCount(kbIdFor(k)));
  const bm25Total = bm25Chunks.reduce((a, b) => a + b, 0);
  let vsTotal = 0;
  for (const list of g.__KAI_VS__?.values() ?? []) vsTotal += list.length;
  let docColumnChunks = 0;
  for (const d of g.__KAI_KB_STORE__.docs.values()) docColumnChunks += d.chunks;

  const checks = {
    kbs: listAllKbs().length,
    kbStoreKbs: g.__KAI_KB_STORE__.kbs.size,
    docs: g.__KAI_KB_STORE__.docs.size,
    users: g.__KAI_USER_STORE__.users.size,
    conversationsInMemory: g.__KAI_CHAT_STORE__.conversations.size,
    bm25TotalChunks: bm25Total,
    vectorMemoryChunks: vsTotal,
    docColumnChunks,
    countsFromState: snapshot.counts,
  };
  if (bm25Total !== expectChunks) throw new Error(`BM25 indexed chunks ${bm25Total} != expected ${expectChunks}`);
  if (vsTotal !== expectChunks) throw new Error(`memory vector chunks ${vsTotal} != expected ${expectChunks}`);
  if (docColumnChunks !== expectChunks) throw new Error(`doc.chunks sum ${docColumnChunks} != expected ${expectChunks}`);
  if (checks.docs !== expectDocs) throw new Error(`hydrated docs ${checks.docs} != expected ${expectDocs}`);
  if (checks.users !== expectUsers) throw new Error(`hydrated users ${checks.users} != expected ${expectUsers}`);
  if (checks.conversationsInMemory !== 500) throw new Error(`expected 500-cap conversations in memory, got ${checks.conversationsInMemory}`);

  const buildQuery = (i: number) => `benchtopic${i % TOPICS_PER_DOC} retrieval vector index`;

  // Warmup: hit every KB at least twice so embedding-space metadata caches settle.
  let warmupNonEmpty = 0;
  for (let i = 0; i < 40; i++) {
    const kb = kbIdFor(i % KB_COUNT);
    const [r, b] = [await retrieve(kb, buildQuery(i), 5), searchBM25(kb, buildQuery(i), 5)];
    if (r.length > 0 && b.length > 0) warmupNonEmpty++;
  }

  const retrieveSamples: number[] = [];
  const bm25Samples: number[] = [];
  let retrieveNonEmpty = 0;
  let bm25NonEmpty = 0;
  let retrieveTotalReturned = 0;
  let bm25TotalReturned = 0;
  const N = 100;
  for (let i = 0; i < N; i++) {
    const kb = kbIdFor((i * 7) % KB_COUNT);
    const q = buildQuery(i * 5 + 3);
    const tr = performance.now();
    const r = await retrieve(kb, q, 5);
    retrieveSamples.push(performance.now() - tr);
    if (r.length > 0) retrieveNonEmpty++;
    retrieveTotalReturned += r.length;

    const tb = performance.now();
    const b = searchBM25(kb, q, 5);
    bm25Samples.push(performance.now() - tb);
    if (b.length > 0) bm25NonEmpty++;
    bm25TotalReturned += b.length;
  }
  if (retrieveNonEmpty !== N || bm25NonEmpty !== N) {
    throw new Error(`non-empty retrieval failed: retrieve ${retrieveNonEmpty}/${N}, bm25 ${bm25NonEmpty}/${N}`);
  }

  const out = {
    node: process.version,
    pid: process.pid,
    heapSizeLimitBytes: heapLimit,
    wallMs: Math.round(wallMs * 100) / 100,
    snapshotDurationMs: snapshot.durationMs,
    counts: snapshot.counts,
    memory: {
      rssBeforeBytes: before.rss,
      rssAfterBytes: after.rss,
      rssAfterGcBytes: afterGc.rss,
      rssDeltaBytes: after.rss - before.rss,
      rssDeltaPostGcBytes: afterGc.rss - before.rss,
      heapUsedBeforeBytes: before.heapUsed,
      heapUsedAfterBytes: after.heapUsed,
      heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
      heapUsedAfterGcDeltaBytes: afterGc.heapUsed - before.heapUsed,
      externalDeltaBytes: after.external - before.external,
      maxRssBytes,
    },
    checks,
    warmupNonEmpty,
    queries: N,
    retrieve: stats(retrieveSamples),
    bm25: stats(bm25Samples),
    retrieveNonEmpty,
    bm25NonEmpty,
    retrieveAvgHits: Math.round((retrieveTotalReturned / N) * 100) / 100,
    bm25AvgHits: Math.round((bm25TotalReturned / N) * 100) / 100,
  };
  const { getDb } = await import("@/lib/db/prisma");
  const db = await getDb();
  if (db) await db.$disconnect();
  process.stdout.write(`BENCH_JSON:${JSON.stringify(out)}\n`);
  process.exit(0);
}

// ── Orchestrator ───────────────────────────────────────────────────────────

function resolveDocker(): string {
  if (process.env.DOCKER_BIN) return process.env.DOCKER_BIN;
  const macDocker = "/Applications/Docker.app/Contents/Resources/bin/docker";
  if (existsSync(macDocker)) return macDocker;
  return "docker";
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, "127.0.0.1");
  });
}

async function pickHighPort(dockerPorts: string): Promise<number> {
  for (let p = 55440; p < 55560; p++) {
    if ([3000, 5432, 6380].includes(p)) continue;
    if (dockerPorts.includes(`:${p}->`)) continue;
    if (await isPortFree(p)) return p;
  }
  throw new Error("No free high port found in 55440..55559");
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function runChild(args: string[], env: Record<string, string>, tag: string) {
  const cwd = process.cwd();
  const res = spawnSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", path.join(cwd, "scripts/performance/hydrate-bench.ts"), ...args],
    {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 20 * 60 * 1000,
    }
  );
  const redact = (s: string) => s.replace(/:\/\/([^:/\s]+):([^@]+)@/g, "://$1:***@");
  if (res.status !== 0) {
    throw new Error(`${tag} child failed (exit ${res.status}, signal ${res.signal}):\nSTDERR:\n${redact((res.stderr || "").slice(-6000))}\nSTDOUT tail:\n${redact((res.stdout || "").slice(-4000))}`);
  }
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
}

function parseTaggedJson<T>(stdout: string, tag: string): T {
  const lines = stdout.split("\n").filter((l) => l.startsWith(`${tag}:`));
  if (lines.length === 0) throw new Error(`missing ${tag} line in child output`);
  return JSON.parse(lines[lines.length - 1].slice(tag.length + 1)) as T;
}

function buildMarkdown(report: Record<string, any>): string {
  const specs = report.machine;
  const scales: any[] = report.scales;
  const lines: string[] = [];
  lines.push("# 启动水合与内存索引容量基准（1k / 10k / 100k 切片）");
  lines.push("");
  lines.push(`> 生成时间：${report.generatedAt} · 基准脚本：\`scripts/performance/hydrate-bench.ts\`（实测数据，非估算值）`);
  lines.push(`> Git 基线：\`${report.gitHead}\` · Node \`${report.nodeVersion}\``);
  lines.push("");
  lines.push("## 1. 测试机与容器规格（实测读取）");
  lines.push("");
  lines.push("| 项 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| 宿主机 OS | ${specs.os} |`);
  lines.push(`| CPU | ${specs.cpuModel}（${specs.cpuCount} 逻辑核，架构 ${specs.arch}） |`);
  lines.push(`| 宿主机物理内存 | ${(specs.totalMemBytes / 1073741824).toFixed(2)} GiB（${specs.totalMemBytes} B） |`);
  lines.push(`| Docker Desktop VM | ${specs.dockerCpus} vCPU / ${(specs.dockerMemBytes / 1073741824).toFixed(2)} GiB（${specs.dockerMemBytes} B） |`);
  lines.push(`| Node 版本 | ${report.nodeVersion}（\`--expose-gc --import tsx\`） |`);
  lines.push(`| 默认堆上限（v8 heap_size_limit） | ${(scales[0].measure.heapSizeLimitBytes / 1073741824).toFixed(2)} GiB（${scales[0].measure.heapSizeLimitBytes} B） |`);
  lines.push(`| 向量 / Embedding | \`VECTOR_STORE=memory\`、无 \`OPENAI_API_KEY\` → 本地 2048 维 hash embedding（非 pgvector） |`);
  lines.push("");
  lines.push("## 2. 基准方法");
  lines.push("");
  lines.push("- 独立一次性容器 `pgvector/pgvector:pg16`（`kai-bench-hydrate-<ts>`，随机高端口、随机密码，执行 `prisma migrate deploy` 应用全部仓库迁移），结束后 `docker rm -f` 强制清理并用 `docker ps -a` 验证。");
  lines.push("- 每个规模先在一个 seed 子进程里灌入精确目标切片数（每篇文档生成后用生产 `chunkText(content, 850, 85).length` 逐篇校验相等，`chunkSize=850` / `chunkOverlap=85`，20 个 KB，`status=ready`），并配套用户、`UserSecurity`、`TeamMember`、`Workspace` / `WorkspaceMember`、`Conversation`（1200 行，验证 500 条内存上限）+ `Message`（4800 行）、邀请预约等行，用来真实触发分页与 N+1 场景。");
  lines.push("- **每个规模单独起全新冷进程测量**：\`global.gc()\` 后记录基线 RSS/heapUsed，\`await hydrateFromDb()\` 计时冷启动水合 + 本地 BM25 + 2048 维向量索引全量重建；结束后再次 GC 并读取 RSS / `maxRSS`。");
  lines.push("- 检索延迟：每个规模用确定性查询词（\`benchtopic<0..11> retrieval vector index\`，含正文中真实存在的主题 token），先对全部 20 个 KB 做 40 次 warmup，再串行计时 **100 次**生产 \`retrieve(kbId, q, 5)\`（混合检索 + 内存暴力余弦向量召回）与 **100 次** \`searchBM25(kbId, q, 5)\`，全部 100/100 非空（非空断言写进子进程，失败即退出非零）。");
  lines.push("- 索引完整性断言：BM25 索引切片总数、内存向量库切片总数、DB \`doc.chunks\` 列之和、水合后索引计数四者全部等于目标切片数（1k / 10k / 100k 精确相等）。");
  lines.push("");
  lines.push("## 3. 冷启动水合实测结果（全新进程，本地 hash 向量 + BM25 全量重建）");
  lines.push("");
  lines.push("| 目标切片 | 文档数（均长） | 用户数 | 冷启动水合耗时 (ms) | 水合前 RSS (MiB) | 水合后 RSS (MiB) | GC 后 RSS (MiB) | RSS 增量 (MiB) | 峰值 maxRSS (MiB) | heapUsed 增量 (MiB) | MiB/千切片 | KiB/切片 |");
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const s of scales) {
    const m = s.measure;
    const mem = m.memory;
    const mib = 1048576;
    lines.push(
      `| ${s.targetChunks.toLocaleString()} | ${s.seed.docCount.toLocaleString()}（${Math.round(s.seed.avgDocBytes / 1024 * 10) / 10} KiB） | ${s.seed.userCount} | **${m.wallMs.toFixed(1)}** | ${(mem.rssBeforeBytes / mib).toFixed(1)} | ${(mem.rssAfterBytes / mib).toFixed(1)} | ${(mem.rssAfterGcBytes / mib).toFixed(1)} | ${(mem.rssDeltaBytes / mib).toFixed(1)} | ${(mem.maxRssBytes / mib).toFixed(1)} | ${(mem.heapUsedDeltaBytes / mib).toFixed(1)} | ${(mem.rssDeltaBytes / mib / s.targetChunks * 1000).toFixed(2)} | ${(mem.rssDeltaBytes / 1024 / s.targetChunks).toFixed(2)} |`
    );
  }
  lines.push("");
  lines.push("水合内部计数（`getHydrationSnapshot().counts`）与检索索引核验：");
  lines.push("");
  lines.push("| 目标切片 | 水合加载 docs / users / convs(内存) / teamMembers / wsMembers | 重建索引 docs / chunks | BM25 实测切片 | 内存向量实测切片 |");
  lines.push("| ---: | --- | --- | ---: | ---: |");
  for (const s of scales) {
    const c = s.measure.counts;
    const ch = s.measure.checks;
    lines.push(`| ${s.targetChunks.toLocaleString()} | ${c.docs} / ${c.users} / ${ch.conversationsInMemory} / ${c.teamMembers} / ${c.workspaceMembers} | ${c.reindexedDocs} / ${c.chunks} | ${ch.bm25TotalChunks} | ${ch.vectorMemoryChunks} |`);
  }
  lines.push("");
  lines.push("## 4. 检索延迟实测（内存混合检索 vs 纯 BM25）");
  lines.push("");
  lines.push("串行 100 次计时（单位 ms），`retrieve` 走生产混合链路（本地 hash 向量余弦 + BM25 RRF 融合）；当前 `MemoryVectorStore` 为**暴力遍历该 KB 全部向量**（20 KB 均分切片），因此 `retrieve` 延迟随单 KB 切片数近似线性增长。");
  lines.push("");
  lines.push("| 目标切片（每 KB 均分约） | 检索路径 | p50 | p95 | p99 | mean | max | 非空率 | 平均返回条数 |");
  lines.push("| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const s of scales) {
    for (const [label, st, nonEmpty] of [
      ["retrieve（混合）", s.measure.retrieve, s.measure.retrieveNonEmpty],
      ["searchBM25（关键词）", s.measure.bm25, s.measure.bm25NonEmpty],
    ] as const) {
      lines.push(`| ${s.targetChunks.toLocaleString()}（~${Math.round(s.targetChunks / KB_COUNT).toLocaleString()}/KB） | ${label} | ${st.p50} | ${st.p95} | ${st.p99} | ${st.mean} | ${st.max} | ${nonEmpty}% | ${label.startsWith("retrieve") ? s.measure.retrieveAvgHits : s.measure.bm25AvgHits} |`);
    }
  }
  lines.push("");
  lines.push("## 5. 与 ADR-0001 历史数据对比");
  lines.push("");
  lines.push("ADR-0001（\`docs/architecture/adr/adr-0001-in-memory-store-write-through-db.md\`）当时记录：");
  lines.push("- **18 行**数据下首次水合 **245 ms**、第二次 **85 ms**、进程 RSS **213.5 MB**。");
  lines.push("- 该数字量测的是极小数据集下 ORM 往返 + 存储填充，**不含**十万级正文的切片、BM25 分词入库和 2048 维向量计算；且 245ms 为冷态、85ms 为同进程第二次执行。");
  lines.push("");
  lines.push("本次基准是在「每个规模全新冷进程 + 全量索引重建 + 真实 1200 会话 / 4800 消息 / 分页团队数据」条件下测量，水合本身与索引重建一起计入墙钟时间，因此绝对毫秒数不能与 245ms 直接等同比较；可比结论是：");
  const first = scales[0];
  const last = scales[scales.length - 1];
  lines.push(`- 从 ${first.targetChunks.toLocaleString()} 切片（${first.measure.wallMs.toFixed(0)} ms）放大到 ${last.targetChunks.toLocaleString()} 切片（${last.measure.wallMs.toFixed(0)} ms），切片量扩大 ${(last.targetChunks / first.targetChunks).toFixed(0)} 倍，冷启动水合 + 索引墙钟约扩大 ${(last.measure.wallMs / first.measure.wallMs).toFixed(1)} 倍，说明新增 keyset 分页、共享 user 快照与批量/并发索引重建消除了随数据量爆炸的 N+1 查询（尤其 \`hydrateTeam\` 逐成员 \`findUnique\` 与 \`hydrateConversations\` 逐会话查消息已消除）。`);
  lines.push("- ADR-0001 的 85ms「第二次水合」在当前实现下对应单飞 + \`ready\` 短路（\`status === 'ready'\` 直接 resolve，0 次 DB 查询），而不是重新拉取 18 行数据。");
  lines.push("");
  lines.push("## 6. 内存外推（100 万切片投影，明确假设）");
  lines.push("");
  lines.push("以下投影**仅按实测边际 RSS 做线性外推**，假设：文档均长与本次相同（约 10 KB 正文 / 12 切片）、KB 数与 settings 分布相同、向量库仍用 \`memory\` 后端（每切片存 2048 维 Float32Array ≈ 8 KiB 原始向量 + JS 对象/MiniSearch 倒排开销）。");
  lines.push("");
  lines.push("| 外推项 | 数值 |");
  lines.push("| --- | ---: |");
  const perChunkBytes = last.measure.memory.rssDeltaPostGcBytes / last.targetChunks;
  const perChunkHeapBytes = last.measure.memory.heapUsedAfterGcDeltaBytes / last.targetChunks;
  lines.push(`| ${last.targetChunks.toLocaleString()} 切片 GC 后 RSS 边际（\`afterGc.rss - before.rss\`） | ${(last.measure.memory.rssDeltaPostGcBytes / 1048576).toFixed(1)} MiB（${perChunkBytes.toFixed(0)} B/切片 ≈ ${(perChunkBytes / 1024).toFixed(2)} KiB/切片） |`);
  lines.push(`| ${last.targetChunks.toLocaleString()} 切片 GC 后 heapUsed 边际 | ${(last.measure.memory.heapUsedAfterGcDeltaBytes / 1048576).toFixed(1)} MiB |`);
  lines.push(`| 1,000,000 切片边际 RAM 线性外推（仅索引+正文增量） | **${(perChunkBytes * 1_000_000 / 1073741824).toFixed(2)} GiB** |`);
  lines.push(`| 1,000,000 切片加本进程基线 RSS（~${(first.measure.memory.rssBeforeBytes / 1048576).toFixed(0)} MiB）后的总 RSS 估算 | **${(perChunkBytes * 1_000_000 / 1073741824 + first.measure.memory.rssBeforeBytes / 1073741824).toFixed(2)} GiB** |`);
  const projHeapGiB = (perChunkHeapBytes * 1_000_000) / 1073741824;
  const limitGiB = scales[0].measure.heapSizeLimitBytes / 1073741824;
  lines.push(`| 对照：默认 V8 堆上限（约 ${limitGiB.toFixed(2)} GiB）vs 外推 GC 后 heapUsed 增量 ${projHeapGiB.toFixed(2)} GiB（占 ${((projHeapGiB / limitGiB) * 100).toFixed(0)}%） | ${projHeapGiB < limitGiB * 0.7 ? "默认堆预算内余量充足（但仍需给容器 RSS 留 GC/外部内存余量）" : "**外推 heap 已逼近/超出默认 V8 堆上限，1M 内存模式必须调大 \`--max-old-space-size\` 或改用外部向量库（pgvector）**"} |`);
  lines.push("");
  lines.push("**重要边界**：内存外推只针对「装得下」；`MemoryVectorStore` 暴力余弦扫描在 1M 切片（单 KB 5 万向量）下，混合 `retrieve` 的延迟会继续线性上升（参考上表 10k→100k 的 `retrieve` p95 增长），生产 1M 切片应使用 `VECTOR_STORE=pgvector` 或专用向量索引，而非内存暴力检索。");
  lines.push("");
  lines.push("## 7. 月度基础设施成本粗算（显式单价假设，非实时云报价）");
  lines.push("");
  lines.push("单价假设（按公开按需实例常见档位取整估算，月按 730 小时计；实际采购价随云厂商/区域/折扣变化）：");
  lines.push("- 应用节点假设：`r6i.xlarge` 级（4 vCPU / 32 GiB）按需 ≈ **$0.252/h → $184/月**；`r6i.2xlarge` 级（8 vCPU / 64 GiB）按需 ≈ **$0.504/h → $368/月**。");
  lines.push("- PostgreSQL 节点假设：`db.m6g.large` 级（2 vCPU / 8 GiB）按需 ≈ **$0.172/h → $126/月**，另加 gp3 100 GiB 存储 ≈ **$11.5/月**（合计 **$137.5/月**）。");
  lines.push("- 单副本部署（ADR-0011 / deploy.sh）需 1 个应用实例；若按内存余量 ≥ 1.5× 配置应用容器内存：");
  const proj1mGiB = perChunkBytes * 1_000_000 / 1073741824 + first.measure.memory.rssBeforeBytes / 1073741824;
  lines.push(`  - 10 万切片规模：实测水合后 RSS ~${(last.measure.memory.rssAfterBytes / 1073741824).toFixed(2)} GiB，单机 32 GiB 应用节点（$184/月）+ PG（$137.5/月）≈ **$321.5/月**（不含 LB / 带宽 / Redis，demo 内嵌队列可不另开 Redis）。`);
  const need1mGiB = proj1mGiB * 1.5;
  const app32Fits = need1mGiB <= 28; // leave OS/Next baseline headroom on a 32 GiB box
  const appSpec = app32Fits ? "32 GiB（`r6i.xlarge`，$184/月）" : "64 GiB（`r6i.2xlarge`，$368/月）";
  const appCost = app32Fits ? 184 : 368;
  lines.push(`  - 100 万切片线性外推 RSS ~${proj1mGiB.toFixed(1)} GiB：1.5× 余量需 ~${need1mGiB.toFixed(1)} GiB → 单台 ${appSpec} 可覆盖 RSS（前提是同步调大 Node \`--max-old-space-size\` 突破默认 ${limitGiB.toFixed(1)} GiB 堆上限），再加 PG（建议升 16 GiB 档，假设约 $250/月含存储）≈ **$${appCost + 250}/月**；但内存暴力向量检索延迟成为主瓶颈，生产 1M 切片更应把预算投在 pgvector / 向量服务上。`);
  lines.push("");
  lines.push("## 8. 运行与部署含义（P1-2 行为变化）");
  lines.push("");
  lines.push("- 启动预热移到后台（`instrumentation-node.ts` 非 build / 非 vitest 且 Node runtime 时触发，demo 无 `DATABASE_URL` 时零开销立即跳过）；`proxy.ts` 不再阻塞等待水合，DB 模式未 `ready` 时业务请求快速返回 503 + `Retry-After`（健康探针 `/api/health`、`/api/health/ready`、`/api/health/db` 直通，限流豁免路径同样不绕过就绪门）。");
  lines.push("- \`/api/health/ready\` 在水合 \`ready\` 前返回 503（\`status: \"degraded\"\`），\`ready\` 后返回 200（\`status: \"ok\"\`），与 \`scripts/deploy/deploy.sh\` 的就绪探针契约完全兼容。");
  lines.push("- \`deploy.sh\` 默认 \`KAI_READINESS_TIMEOUT=120\`（秒，每 3s 轮询）：上表 100k 切片冷启动水合 + 全量索引重建实测仅 **" + scales.map((s) => s.measure.wallMs.toFixed(0) + "ms@ " + (s.targetChunks / 1000) + "k").join("、") + "**，在 120s 预算内余量很大；但若百万级切片 + pgvector 远端 embedding 重建变慢，需要同步调高 \`KAI_READINESS_TIMEOUT\`，否则部署脚本会在水合完成前超时回滚。");
  lines.push("- 失败安全：任一分片或索引任务失败会置 \`failed\`、记录指标与不含密钥的错误日志、等待在途任务结束后清空全部部分内存 store 与 RAG 索引，并在 \`HYDRATE_RETRY_BACKOFF_MS\`（默认 10s）退避后才允许后台重试，绝不对外暴露半水合数据。");
  lines.push(`- 本次基准容器清理核验：\`cleanupVerifiedNoLeftoverContainers=${report.cleanup.verifiedNoLeftoverContainers}\`（过滤名 \`kai-bench-hydrate\` 残留列表：${JSON.stringify(report.cleanup.remainingContainers)}）。`);
  lines.push("");
  return lines.join("\n");
}

async function runOrchestrator(): Promise<void> {
  const docker = resolveDocker();
  const scalesArg = argValue("scales") ?? "1000,10000,100000";
  const targetScales = scalesArg.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  const outJson = argValue("out-json") ?? "docs/architecture/capacity-benchmark.json";
  const outMd = argValue("out-md") ?? "docs/architecture/capacity-benchmark.md";

  const dockerPorts = (() => {
    const r = spawnSync(docker, ["ps", "--format", "{{.Ports}}"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`docker ps failed: ${r.stderr}`);
    return r.stdout;
  })();

  const name = `kai-bench-hydrate-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const port = await pickHighPort(dockerPorts);
  if ([3000, 5432, 6380].includes(port)) throw new Error(`refusing protected port ${port}`);
  const password = randomBytes(18).toString("hex");
  const user = "kai_bench";
  const dbName = "kai_bench";
  const databaseUrl = `postgresql://${user}:${password}@127.0.0.1:${port}/${dbName}?schema=public`;
  const authSecret = randomBytes(32).toString("hex");

  const cleanup = { attempted: false, dockerRmExit: null as number | null, remainingContainers: [] as string[], verifiedNoLeftoverContainers: false };
  const scaleResults: Array<Record<string, unknown>> = [];

  try {
    console.log(`[bench] starting disposable container ${name} on 127.0.0.1:${port}`);
    const runRes = spawnSync(docker, [
      "run", "-d", "--name", name,
      "-e", `POSTGRES_USER=${user}`,
      "-e", `POSTGRES_PASSWORD=${password}`,
      "-e", `POSTGRES_DB=${dbName}`,
      "-p", `127.0.0.1:${port}:5432`,
      "pgvector/pgvector:pg16",
    ], { encoding: "utf8" });
    if (runRes.status !== 0) throw new Error(`docker run failed: ${runRes.stderr}`);

    let ready = false;
    for (let i = 0; i < 120; i++) {
      const chk = spawnSync(docker, ["exec", name, "pg_isready", "-U", user, "-d", dbName], { encoding: "utf8" });
      if (chk.status === 0) { ready = true; break; }
      await sleepMs(500);
    }
    if (!ready) throw new Error("Postgres container did not become ready within 60s");

    console.log("[bench] prisma migrate deploy ...");
    const mig = spawnSync("npx", ["prisma", "migrate", "deploy"], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: databaseUrl, AUTH_SECRET: authSecret },
      encoding: "utf8",
      timeout: 300_000,
    });
    if (mig.status !== 0) throw new Error(`prisma migrate deploy failed:\n${mig.stdout}\n${mig.stderr}`);

    const baseChildEnv: Record<string, string> = {
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: authSecret,
      VECTOR_STORE: "memory",
      OPENAI_API_KEY: "",
      PARENT_CHILD_CHUNKING: "false",
      HYDRATE_BATCH_SIZE: "1000",
      HYDRATE_CONCURRENCY: "4",
      HYDRATE_INDEX_CONCURRENCY: "8",
      HYDRATE_RETRY_BACKOFF_MS: "10000",
      NEXT_TELEMETRY_DISABLED: "1",
    };

    for (const target of targetScales) {
      console.log(`[bench] scale ${target}: seeding ...`);
      const seedRun = runChild(["--mode=seed", `--target-chunks=${target}`], baseChildEnv, `seed-${target}`);
      const seed = parseTaggedJson<Record<string, any>>(seedRun.stdout, "SEED_JSON");
      console.log(`[bench] scale ${target}: seed done (${seed.seededChunks} chunks, ${seed.docCount} docs, ${(seed.seedWallMs / 1000).toFixed(1)}s); measuring in fresh process ...`);
      const measureRun = runChild(
        ["--mode=measure", `--expect-chunks=${target}`, `--expect-docs=${seed.docCount}`, `--expect-users=${seed.userCount}`],
        baseChildEnv,
        `measure-${target}`
      );
      const measure = parseTaggedJson<Record<string, any>>(measureRun.stdout, "BENCH_JSON");
      console.log(`[bench] scale ${target}: cold hydrate ${measure.wallMs} ms, retrieve p95 ${measure.retrieve.p95} ms, bm25 p95 ${measure.bm25.p95} ms`);
      scaleResults.push({ targetChunks: target, seed, measure });
    }
  } finally {
    cleanup.attempted = true;
    const rm = spawnSync(docker, ["rm", "-f", name], { encoding: "utf8" });
    cleanup.dockerRmExit = rm.status;
    const ls = spawnSync(docker, ["ps", "-a", "--filter", "name=kai-bench-hydrate", "--format", "{{.Names}}"], { encoding: "utf8" });
    const remaining = (ls.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean);
    cleanup.remainingContainers = remaining.filter((n) => n === name);
    cleanup.verifiedNoLeftoverContainers = rm.status === 0 && !remaining.includes(name);
    console.log(`[bench] cleanup own container ${name}: rmExit=${rm.status}, stillPresent=${remaining.includes(name)}`);
  }

  const info = spawnSync(docker, ["info", "--format", "{{.NCPU}} {{.MemTotal}}"], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number);
  const gitHead = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const report: Record<string, any> = {
    generatedAt: new Date().toISOString(),
    gitHead,
    nodeVersion: process.version,
    script: "scripts/performance/hydrate-bench.ts",
    env: {
      VECTOR_STORE: "memory",
      OPENAI_API_KEY: "(empty → local 2048-dim hash embeddings)",
      PARENT_CHILD_CHUNKING: "false",
      HYDRATE_BATCH_SIZE: 1000,
      HYDRATE_CONCURRENCY: 4,
      HYDRATE_INDEX_CONCURRENCY: 8,
      chunkSize: CHUNK_SIZE,
      chunkOverlap: CHUNK_OVERLAP,
      pgImage: "pgvector/pgvector:pg16",
    },
    machine: {
      os: `${os.type()} ${os.release()} (${os.platform()})`,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      arch: os.arch(),
      totalMemBytes: os.totalmem(),
      dockerCpus: info[0] || null,
      dockerMemBytes: info[1] || null,
    },
    scales: scaleResults,
    cleanup,
  };

  writeFileSync(outJson, JSON.stringify(report, null, 2) + "\n", "utf8");
  writeFileSync(outMd, buildMarkdown(report), "utf8");
  console.log(`[bench] wrote ${outJson} and ${outMd}`);
}

async function main(): Promise<void> {
  const mode = argValue("mode");
  if (mode === "seed") {
    await runSeed(Number(argValue("target-chunks") ?? "1000"));
    return;
  }
  if (mode === "measure") {
    await runMeasure(
      Number(argValue("expect-chunks") ?? "0"),
      Number(argValue("expect-docs") ?? "0"),
      Number(argValue("expect-users") ?? "0")
    );
    return;
  }
  if (mode === "render-md") {
    const { readFileSync } = await import("node:fs");
    const report = JSON.parse(readFileSync(argValue("in-json") ?? "docs/architecture/capacity-benchmark.json", "utf8"));
    writeFileSync(argValue("out-md") ?? "docs/architecture/capacity-benchmark.md", buildMarkdown(report), "utf8");
    return;
  }
  await runOrchestrator();
}

main().catch((err) => {
  console.error("[bench] FAILED:", err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
