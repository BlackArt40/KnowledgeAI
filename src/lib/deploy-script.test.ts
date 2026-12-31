import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// P0-8：直接执行真实的 scripts/deploy/deploy.sh（bash 子进程），只在 PATH 前置
// 注入记录调用并模拟退出码/状态的 mock `docker` 与 mock `curl` 可执行文件，
// 不 mock 脚本内部函数或跳过其控制流。.sh 不计入 v8 覆盖率。

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT_PATH = join(REPO_ROOT, "scripts", "deploy", "deploy.sh");
const COMPOSE_PATH = join(REPO_ROOT, "docker-compose.yml");
const PREV_IMAGE = "registry.example.com/knowledgeai:prod-previous";
const TARGET_IMAGE = "ghcr.io/acme/knowledgeai:prod-abc123";

// mock docker：把每次调用的完整参数与生效的 KAI_IMAGE 追加到日志；对 compose
// 子命令返回可脚本化的结果；任何计划外调用（如 docker stop/rm/run -p）以 99 失败。
const MOCK_DOCKER = [
  "#!/usr/bin/env bash",
  "set -u",
  'printf \'ARGS=%s | KAI_IMAGE=%s\\n\' "$*" "${KAI_IMAGE:-}" >> "$MOCK_LOG"',
  'args=" $* "',
  "",
  'if [[ "$args" == *" ps -q app "* ]]; then',
  '  echo "cid-app-1"',
  "  exit 0",
  "fi",
  "",
  'if [[ "${1:-}" == "inspect" ]]; then',
  '  if [[ "$args" == *"Config.Image"* ]]; then',
  '    printf \'%s\\n\' "${MOCK_PREV_IMAGE:-registry.example.com/knowledgeai:prod-previous}"',
  "  else",
  '    cur="$(cat "$MOCK_STATE/current_image" 2>/dev/null || echo unknown)"',
  '    if [ -n "${MOCK_CRASH_IMAGE:-}" ] && [ "$cur" = "$MOCK_CRASH_IMAGE" ]; then',
  '      echo "restarting"',
  "    else",
  '      echo "running"',
  "    fi",
  "  fi",
  "  exit 0",
  "fi",
  "",
  'if [[ "$args" == *" pull app worker "* ]]; then',
  '  if [ "${MOCK_PULL_FAIL:-0}" = "1" ]; then',
  '    echo "mock pull failure" >&2',
  "    exit 1",
  "  fi",
  "  exit 0",
  "fi",
  "",
  'if [[ "$args" == *" run --rm migrate "* ]]; then',
  '  if [ "${MOCK_MIGRATE_FAIL:-0}" = "1" ]; then',
  '    echo "mock migration failure" >&2',
  "    exit 1",
  "  fi",
  "  exit 0",
  "fi",
  "",
  'if [[ "$args" == *" up -d --no-build app worker "* ]]; then',
  '  printf \'%s\' "${KAI_IMAGE:-}" > "$MOCK_STATE/current_image"',
  '  if [ -n "${MOCK_UP_FAIL_IMAGE:-}" ] && [ "${MOCK_UP_FAIL_IMAGE}" = "${KAI_IMAGE:-}" ]; then',
  '    echo "mock up failure" >&2',
  "    exit 1",
  "  fi",
  "  exit 0",
  "fi",
  "",
  'echo "unexpected docker invocation: $*" >&2',
  "exit 99",
  "",
].join("\n");

// mock curl：模拟 `-w '%{http_code}'` 输出纯状态码；当前运行的镜像等于
// MOCK_UNHEALTHY_IMAGE 时返回 503，否则返回 200（模拟回滚后恢复就绪）。
const MOCK_CURL = [
  "#!/usr/bin/env bash",
  "set -u",
  'printf \'%s\\n\' "$*" >> "$MOCK_CURL_LOG"',
  'cur="$(cat "$MOCK_STATE/current_image" 2>/dev/null || true)"',
  'if [ -n "${MOCK_UNHEALTHY_IMAGE:-}" ] && [ "$cur" = "$MOCK_UNHEALTHY_IMAGE" ]; then',
  "  printf '503'",
  "else",
  "  printf '200'",
  "fi",
  "exit 0",
  "",
].join("\n");

interface DockerCall {
  args: string;
  image: string;
}

interface Harness {
  root: string;
  binDir: string;
  stateDir: string;
  logFile: string;
  curlLogFile: string;
  envFile: string;
  composeFile: string;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "kai-deploy-test-"));
  tempDirs.push(root);
  const binDir = join(root, "bin");
  const stateDir = join(root, "state");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const logFile = join(stateDir, "docker.log");
  const curlLogFile = join(stateDir, "curl.log");
  const envFile = join(root, ".env");
  const composeFile = join(root, "docker-compose.yml");

  writeFileSync(logFile, "");
  writeFileSync(curlLogFile, "");
  writeFileSync(envFile, "AUTH_SECRET=test-secret\n");
  writeFileSync(composeFile, "services: {}\n");
  writeFileSync(join(stateDir, "current_image"), PREV_IMAGE);

  const dockerBin = join(binDir, "docker");
  const curlBin = join(binDir, "curl");
  writeFileSync(dockerBin, MOCK_DOCKER, { mode: 0o755 });
  writeFileSync(curlBin, MOCK_CURL, { mode: 0o755 });
  chmodSync(dockerBin, 0o755);
  chmodSync(curlBin, 0o755);

  return { root, binDir, stateDir, logFile, curlLogFile, envFile, composeFile };
}

function runDeploy(
  h: Harness,
  options: { args?: string[]; env?: Record<string, string> } = {}
) {
  const result = spawnSync("bash", [SCRIPT_PATH, ...(options.args ?? [])], {
    cwd: h.root, // 故意不在仓库根目录执行，验证脚本按自身路径定位且与 CWD 无关
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: `${h.binDir}:${process.env.PATH ?? ""}`,
      MOCK_LOG: h.logFile,
      MOCK_CURL_LOG: h.curlLogFile,
      MOCK_STATE: h.stateDir,
      KAI_IMAGE: "",
      KAI_ENV_FILE: h.envFile,
      KAI_COMPOSE_FILE: h.composeFile,
      KAI_READINESS_TIMEOUT: "2",
      KAI_POLL_INTERVAL_S: "0.2",
      ...options.env,
    },
  });
  if (result.error) throw result.error;

  const lines = readFileSync(h.logFile, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("ARGS="));
  const calls: DockerCall[] = lines.map((line) => {
    const sep = line.lastIndexOf(" | KAI_IMAGE=");
    return {
      args: line.slice("ARGS=".length, sep),
      image: line.slice(sep + " | KAI_IMAGE=".length),
    };
  });
  const curlCalls = readFileSync(h.curlLogFile, "utf8")
    .split("\n")
    .filter(Boolean);
  const output = `${result.stdout}\n${result.stderr}`;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output, calls, curlCalls };
}

function indexOfCall(calls: DockerCall[], needle: string, from = 0): number {
  return calls.findIndex((c, i) => i >= from && c.args.includes(needle));
}

describe("scripts/deploy/deploy.sh (P0-8 honest single-replica deploy)", () => {
  it("is executable, uses worker.mjs via compose and never blue-green/worker.js", () => {
    expect(existsSync(SCRIPT_PATH)).toBe(true);
    expect(statSync(SCRIPT_PATH).mode & 0o111).toBeGreaterThan(0);

    const script = readFileSync(SCRIPT_PATH, "utf8");
    expect(script).not.toContain("worker.js");
    expect(script).not.toContain("blue-green");
    expect(script).not.toMatch(/blue-green\.sh/);

    const compose = readFileSync(COMPOSE_PATH, "utf8");
    expect(compose).toContain('command: ["node", "worker.mjs"]');
    expect(compose).toContain("image: ${KAI_IMAGE:-knowledgeai:local}");
  });

  it("happy path: records PREV_IMAGE, pulls, migrates before switching, gates on readiness 200", () => {
    const h = makeHarness();
    // 通过位置参数传目标镜像
    const r = runDeploy(h, { args: [TARGET_IMAGE] });

    expect(r.status, r.output).toBe(0);
    expect(r.stderr).toBe("");

    const pullIdx = indexOfCall(r.calls, "pull app worker");
    const migrateIdx = indexOfCall(r.calls, "run --rm migrate");
    const upIdx = indexOfCall(r.calls, "up -d --no-build app worker");

    expect(pullIdx).toBeGreaterThanOrEqual(0);
    expect(migrateIdx).toBeGreaterThan(pullIdx);
    expect(upIdx).toBeGreaterThan(migrateIdx);

    // pull 与 up 都带目标镜像；up 带 --no-build 且只针对 app worker（不碰 postgres/redis）
    expect(r.calls[pullIdx].image).toBe(TARGET_IMAGE);
    expect(r.calls[upIdx].image).toBe(TARGET_IMAGE);
    expect(r.calls[upIdx].args.trim().endsWith("up -d --no-build app worker")).toBe(true);
    expect(r.calls.filter((c) => c.args.includes("up -d"))).toHaveLength(1);

    // 切换前记录了 PREV_IMAGE
    expect(
      indexOfCall(r.calls, "Config.Image") >= 0
    ).toBe(true);
    expect(indexOfCall(r.calls, "Config.Image")).toBeLessThan(pullIdx);

    // compose 调用统一传 --env-file 与 -f，保证 DB/Redis 变量插值一致
    expect(r.calls[pullIdx].args).toContain(`--env-file ${h.envFile}`);
    expect(r.calls[pullIdx].args).toContain(`-f ${h.composeFile}`);

    // readiness 检查打到 /api/health/ready 而非 liveness /api/health
    expect(r.curlCalls.length).toBeGreaterThanOrEqual(1);
    for (const line of r.curlCalls) {
      expect(line).toContain("http://127.0.0.1:3000/api/health/ready");
      expect(line).not.toContain("0.0.0.0");
    }

    // 没有停机空窗式的 down/stop，也没有额外端口绑定或 docker run 直起容器
    for (const c of r.calls) {
      expect(c.args).not.toMatch(/compose .* (down|stop)\b/);
      expect(c.args).not.toContain("run -d");
      expect(c.args).not.toContain("-p ");
    }
  });

  it("aborts with non-zero exit on migrate failure without switching app/worker", () => {
    const h = makeHarness();
    const r = runDeploy(h, {
      env: { KAI_IMAGE: TARGET_IMAGE, MOCK_MIGRATE_FAIL: "1" },
    });

    expect(r.status).not.toBe(0);
    expect(indexOfCall(r.calls, "pull app worker")).toBeGreaterThanOrEqual(0);
    expect(indexOfCall(r.calls, "run --rm migrate")).toBeGreaterThanOrEqual(0);
    // 迁移失败：绝不执行 app/worker 的 up（也没有回滚 up），旧容器不动
    expect(indexOfCall(r.calls, "up -d --no-build app worker")).toBe(-1);
    expect(r.output).toContain("migrate deploy failed");
  });

  it("aborts without touching containers when image pull fails", () => {
    const h = makeHarness();
    const r = runDeploy(h, {
      env: { KAI_IMAGE: TARGET_IMAGE, MOCK_PULL_FAIL: "1" },
    });

    expect(r.status).not.toBe(0);
    expect(indexOfCall(r.calls, "pull app worker")).toBeGreaterThanOrEqual(0);
    expect(indexOfCall(r.calls, "run --rm migrate")).toBe(-1);
    expect(indexOfCall(r.calls, "up -d --no-build app worker")).toBe(-1);
  });

  it("rolls back app/worker to PREV_IMAGE and re-checks readiness when readiness fails, still exits non-zero", () => {
    const h = makeHarness();
    const r = runDeploy(h, {
      env: { KAI_IMAGE: TARGET_IMAGE, MOCK_UNHEALTHY_IMAGE: TARGET_IMAGE },
    });

    expect(r.status).toBe(1);
    const upCalls = r.calls
      .map((c, i) => ({ ...c, index: i }))
      .filter((c) => c.args.includes("up -d --no-build app worker"));
    expect(upCalls).toHaveLength(2);
    expect(upCalls[0].image).toBe(TARGET_IMAGE);
    expect(upCalls[1].image).toBe(PREV_IMAGE);
    expect(upCalls[1].index).toBeGreaterThan(upCalls[0].index);

    // 回滚后 readiness 重新通过（current_image 已切回 PREV_IMAGE，mock curl 返回 200）
    expect(r.output).toContain("DEPLOY FAILED");
    expect(r.output).toContain("rollback succeeded");
    expect(r.output).not.toContain("Manual intervention required");
  });

  it("detects crash-restarting app container during readiness and rolls back fast", () => {
    const h = makeHarness();
    const started = Date.now();
    const r = runDeploy(h, {
      env: {
        KAI_IMAGE: TARGET_IMAGE,
        MOCK_CRASH_IMAGE: TARGET_IMAGE,
        KAI_READINESS_TIMEOUT: "20",
      },
    });
    const elapsedMs = Date.now() - started;

    expect(r.status).toBe(1);
    // 不傻等 20s readiness 超时：发现 restarting 立即失败并触发回滚
    expect(elapsedMs).toBeLessThan(10_000);
    const upCalls = r.calls.filter((c) => c.args.includes("up -d --no-build app worker"));
    expect(upCalls).toHaveLength(2);
    expect(upCalls[1].image).toBe(PREV_IMAGE);
    expect(r.output).toContain("restarting");
    expect(r.output).toContain("rollback succeeded");
  });
});
