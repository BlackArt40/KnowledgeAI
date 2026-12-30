// Acceptance smoke runner (lib / limits / infra only; http & ui retired 2026-12-30).
//
//   npx tsx scripts/smoke/run-all.ts --group lib
//   npx tsx scripts/smoke/run-all.ts --group limits
//   npx tsx scripts/smoke/run-all.ts --group infra --parallel 2
//   npx tsx scripts/smoke/run-all.ts --only parser --json /tmp/smoke.json
//
// Each script is spawned as its own tsx process with BASE_URL exported. A script's
// exit code is the verdict; a missing prerequisite is a SKIP (never a failure).
//
// The report (JSON + Markdown) lands in scripts/smoke/.report/ so CI can
// upload it as an artifact.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SMOKE_ALL_GROUPS, SMOKE_GROUPS, SMOKE_MANIFEST, type SmokeEntry, type SmokeGroup, type SmokePrereq } from "./lib/manifest";
import { resolveSmokeBase } from "./lib/base-url";
import { ocrAvailable } from "./lib/ocr-available";

const ROOT = resolve(__dirname, "../..");
const REPORT_DIR = join(ROOT, "scripts/smoke/.report");
const DEFAULT_TIMEOUT_MS = 180_000;

type Verdict = "pass" | "fail" | "skip" | "timeout";

interface Result {
  id: string;
  group: SmokeGroup;
  verdict: Verdict;
  ms: number;
  exitCode: number | null;
  summary: string;
  note?: string;
  outputTail: string[];
}

// ── CLI ──────────────────────────────────────────────────────────────────

interface Options {
  groups: SmokeGroup[];
  only: string[];
  skip: string[];
  parallel: number;
  json: string | null;
  list: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { groups: [], only: [], skip: [], parallel: 1, json: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? "";
    switch (arg) {
      case "--group":
      case "-g": {
        const raw = next();
        const groups = raw === "all" ? [...SMOKE_ALL_GROUPS] : (raw.split(",").filter(Boolean) as SmokeGroup[]);
        for (const g of groups) {
          if (!SMOKE_GROUPS.includes(g)) throw new Error(`unknown group "${g}" (expected ${SMOKE_GROUPS.join("|")}|all)`);
        }
        opts.groups.push(...groups);
        break;
      }
      case "--only": opts.only.push(next()); break;
      case "--skip": opts.skip.push(next()); break;
      case "--parallel": opts.parallel = Math.max(1, Number(next()) || 1); break;
      case "--json": opts.json = next(); break;
      case "--list": opts.list = true; break;
      case "--timeout": process.env.SMOKE_TIMEOUT_MS = next(); break;
      case "--help":
      case "-h":
        console.log(helpText());
        process.exit(0);
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown flag ${arg} (try --help)`);
        opts.only.push(arg);
    }
  }
  if (opts.groups.length === 0) opts.groups = [...SMOKE_ALL_GROUPS];
  return opts;
}

function helpText(): string {
  return [
    "Acceptance smoke runner (groups: lib, limits, infra)",
    "",
    "  --group, -g <lib|limits|infra|all>  groups to run (default: all = lib,infra;",
    "                                      comma-joined allowed)",
    "  --only <substring>                  run matching ids only (repeatable / positional)",
    "  --skip <substring>                  drop matching ids (repeatable)",
    "  --parallel <n>                      concurrent scripts (default 1)",
    "  --json <path>                       extra JSON report path",
    "  --timeout <ms>                      default per-script timeout (default 180000)",
    "  --list                              print the manifest and exit",
    "",
    `Environment: BASE_URL (default ${resolveSmokeBase()}).`,
    "",
    "Notes:",
    "  * `limits` asserts the documented DEFAULT rate-limit tiers and needs its",
    "    own server started with .env.example defaults (excluded from `all`).",
  ].join("\n");
}

// ── prerequisites ────────────────────────────────────────────────────────

async function reachable(url: string, timeoutMs = 2500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.status < 500 || res.status === 503;
  } catch {
    return false;
  }
}

let prereqCache: Map<SmokePrereq, string | null> | null = null;

/** Returns the skip reason for a missing prerequisite, or null when satisfied. */
async function missingPrereq(prereq: SmokePrereq): Promise<string | null> {
  if (!prereqCache) prereqCache = new Map();
  const cached = prereqCache.get(prereq);
  if (cached !== undefined) return cached;

  let reason: string | null = null;
  switch (prereq) {
    case "ocr":
      if (!ocrAvailable()) reason = "tesseract language packs missing in .tessdata/ (or OCR_ENABLED=false)";
      break;
    case "db":
      if (!process.env.DATABASE_URL) reason = "DATABASE_URL not set";
      break;
    case "s3":
      if (!["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY", "S3_SECRET_KEY"].every((k) => process.env[k])) {
        reason = "S3_* not set (needs a MinIO/S3 endpoint)";
      }
      break;
  }
  prereqCache.set(prereq, reason);
  return reason;
}

// ── execution ────────────────────────────────────────────────────────────

function runScript(entry: SmokeEntry, base: string, timeoutMs: number): Promise<Result> {
  const rel = `scripts/smoke/${entry.id}.ts`;
  const started = Date.now();

  return new Promise<Result>((done) => {
    const child = spawn("npx", ["tsx", rel], {
      cwd: ROOT,
      env: { ...process.env, BASE_URL: base },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString(); });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      const lines = out.split("\n").map((l) => l.trimEnd()).filter(Boolean);
      const summary = lines.length ? lines[lines.length - 1] : "(no output)";
      const verdict: Verdict = timedOut ? "timeout" : exitCode === 0 ? "pass" : "fail";
      done({
        id: entry.id,
        group: entry.group,
        verdict,
        ms: Date.now() - started,
        exitCode,
        summary: timedOut ? `timed out after ${timeoutMs}ms` : summary,
        note: entry.note,
        outputTail: lines.slice(-40),
      });
    };

    child.on("error", (err) => {
      out += `\nspawn error: ${String(err)}`;
      finish(1);
    });
    child.on("close", (code) => finish(code));
  });
}

async function runPool(entries: SmokeEntry[], parallel: number, runner: (e: SmokeEntry) => Promise<Result>, onDone: (r: Result) => void): Promise<Result[]> {
  const results: Result[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(parallel, entries.length) }, async () => {
    while (cursor < entries.length) {
      const entry = entries[cursor++];
      const result = await runner(entry);
      results.push(result);
      onDone(result);
    }
  });
  await Promise.all(workers);
  return results;
}

// ── reporting ────────────────────────────────────────────────────────────

const ICON: Record<Verdict, string> = { pass: "✅", fail: "❌", skip: "⏭️", timeout: "⏰" };

function formatResult(r: Result): string {
  const secs = `${(r.ms / 1000).toFixed(1)}s`;
  const detail = r.verdict === "pass" ? "" : ` ${r.summary}`;
  return `${ICON[r.verdict]} [${r.group}] ${r.id} (${secs})${detail}`;
}

function markdown(results: Result[], base: string, startedAt: Date): string {
  const totals = count(results);
  const rows = results.map((r) => `| ${ICON[r.verdict]} | \`${r.group}\` | \`${r.id}\` | ${(r.ms / 1000).toFixed(1)}s | ${r.summary.replace(/\|/g, "\\|")} |`);
  const failed = results.filter((r) => r.verdict === "fail" || r.verdict === "timeout");
  const details = failed
    .map((r) => `### ${r.id}\n\n\`\`\`\n${r.outputTail.join("\n")}\n\`\`\``)
    .join("\n\n");
  return [
    `# 验收 smoke 套件报告`,
    "",
    `- 时间：${startedAt.toISOString()}`,
    `- 服务地址：${base}`,
    `- 结果：通过 ${totals.pass} / 失败 ${totals.fail + totals.timeout} / 跳过 ${totals.skip}（共 ${results.length}）`,
    "",
    "| 状态 | 分组 | 脚本 | 耗时 | 摘要 |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    ...(details ? ["## 失败详情", "", details] : []),
  ].join("\n");
}

function count(results: Result[]): Record<Verdict, number> {
  return {
    pass: results.filter((r) => r.verdict === "pass").length,
    fail: results.filter((r) => r.verdict === "fail").length,
    timeout: results.filter((r) => r.verdict === "timeout").length,
    skip: results.filter((r) => r.verdict === "skip").length,
  };
}

// ── main ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.list) {
    for (const e of SMOKE_MANIFEST) console.log(`${e.group.padEnd(6)} ${e.id}`);
    return;
  }

  const base = resolveSmokeBase();
  const matches = (id: string, patterns: string[]) => patterns.length === 0 || patterns.some((p) => id.includes(p));
  const entries = SMOKE_MANIFEST.filter(
    (e) => opts.groups.includes(e.group) && matches(e.id, opts.only) && !opts.skip.some((p) => e.id.includes(p))
  );
  if (entries.length === 0) throw new Error("no scripts selected - check --group/--only/--skip");

  console.log(`smoke runner: ${entries.length} script(s) | groups=${opts.groups.join(",")} | base=${base} | parallel=${opts.parallel}`);
  const startedAt = new Date();

  // Preflight: limits/infra scripts expect a server on BASE_URL for setup/probing.
  const needsServer = entries.some((e) => e.group === "limits" || e.group === "infra");
  const serverUp = needsServer ? await reachable(`${base}/api/health`, 5000) : true;
  if (!serverUp) {
    console.error(`\n⚠️  no server at ${base} - limits/infra scripts will be reported as failures. Start the server first.\n`);
  }

  const runEntry = async (entry: SmokeEntry): Promise<Result> => {
    if ((entry.group === "limits" || entry.group === "infra") && !serverUp) {
      return { id: entry.id, group: entry.group, verdict: "fail", ms: 0, exitCode: null, summary: `server unreachable at ${base}`, outputTail: [] };
    }
    for (const pre of entry.prereq ?? []) {
      const reason = await missingPrereq(pre);
      if (reason) {
        return { id: entry.id, group: entry.group, verdict: "skip", ms: 0, exitCode: null, summary: `SKIP (${reason})`, note: entry.note, outputTail: [] };
      }
    }
    const envTimeout = Number(process.env.SMOKE_TIMEOUT_MS ?? 0);
    const timeoutMs = entry.timeoutMs ?? (envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS);
    return runScript(entry, base, timeoutMs);
  };

  const results: Result[] = await runPool(entries, opts.parallel, runEntry, (r) => {
    console.log(formatResult(r));
    if (r.verdict === "fail" || r.verdict === "timeout") {
      for (const line of r.outputTail.slice(-12)) console.log(`    │ ${line}`);
    }
  });

  const totals = count(results);
  const failures = totals.fail + totals.timeout;
  console.log(
    `\nsmoke summary: ${totals.pass} passed, ${failures} failed, ${totals.skip} skipped (${results.length} total, ${((Date.now() - startedAt.getTime()) / 1000).toFixed(0)}s)`
  );

  mkdirSync(REPORT_DIR, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const groupTag = opts.groups.join("-") || "all";
  const jsonPath = opts.json ?? join(REPORT_DIR, `smoke-${stamp}-${groupTag}.json`);
  const mdPath = jsonPath.replace(/\.json$/, ".md");
  writeFileSync(jsonPath, JSON.stringify({ startedAt: startedAt.toISOString(), base, groups: opts.groups, totals, results }, null, 2));
  writeFileSync(mdPath, markdown(results, base, startedAt));
  console.log(`report: ${jsonPath}`);

  process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`smoke runner failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});
