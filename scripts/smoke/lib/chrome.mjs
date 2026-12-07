// Shared Chrome binary resolution + launch helper for the CDP-based UI smoke
// scripts.
//
// Historically every UI script hardcoded the macOS app path, so the whole
// group could only ever run on one developer machine. Resolution order:
//   1. CHROME_PATH / CHROME_BIN env (CI sets CHROME_PATH)
//   2. the common macOS / Linux install locations
// `resolveChrome()` still returns the first candidate when nothing exists so
// each script keeps its own "Chrome not found" error (with a CHROME_PATH hint).
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";

const CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
].filter(Boolean);

export function resolveChrome() {
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  return CANDIDATES[0];
}

export const CHROME = resolveChrome();

/**
 * Chrome flags that pin the browser locale to zh-CN.
 *
 * The app resolves the UI locale as `kai-locale` cookie -> Accept-Language ->
 * zh-CN (src/lib/i18n/server.ts), and every UI smoke script drives the Chinese
 * UI by its visible text. A fresh profile on a CI runner sends
 * `Accept-Language: en-US`, so the app would render English and every
 * text-located assertion would fail (the one script that already passed
 * --lang=zh-CN was the only UI script green on the runner). `--accept-lang`
 * sets the request header, `--lang` the browser/navigator language.
 */
export const LOCALE_ARGS = ["--lang=zh-CN", "--accept-lang=zh-CN,zh;q=0.9"];

export function chromeMissingMessage(path = CHROME) {
  return `Chrome not found at ${path} (install Chrome/Chromium or set CHROME_PATH)`;
}

// ── Launch helper ─────────────────────────────────────────────────────────
//
// 每个 ui 脚本都自己 spawn 一次 Chrome 再轮询 20s 等调试端口。CI 上 ui 组与
// dev server / vite preview 抢 4 核，首个 Chrome 冷启动偶发超过 20s，整组
// smoke 直接判红（2026-12-04 实测一次，见 #167）；而 `stdio: "ignore"` 把
// 浏览器自己的报错全丢了，超时后只剩一句 "not reachable"，无法取证。
//
// 这里统一成：45s 预算（`SMOKE_CHROME_TIMEOUT_MS` 可覆盖）+ 失败换一个干净
// profile 重试一次 + 把 Chrome 输出落到 `/tmp/kai-chrome-<name>.log` 并把尾部
// 附在错误里。

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_LOG_BYTES = 64 * 1024;
const LOG_TAIL_LINES = 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function chromeLogPath(name) {
  return `/tmp/kai-chrome-${name}.log`;
}

async function portReady(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    return r.ok;
  } catch {
    return false;
  }
}

function logTail(log) {
  const lines = log.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  return lines.slice(-LOG_TAIL_LINES).join("\n");
}

async function launchAttempt({ name, port, profile, args, timeoutMs }) {
  const child = spawn(CHROME, [
    "--headless=new",
    ...LOCALE_ARGS,
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    ...args,
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let log = "";
  const collect = (chunk) => {
    if (log.length < MAX_LOG_BYTES) log += chunk.toString();
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  let exited = false;
  child.on("exit", () => { exited = true; });

  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (exited) break;
    if (await portReady(port)) return child;
    await sleep(300);
  }

  try { child.kill("SIGKILL"); } catch {}
  const logPath = chromeLogPath(name);
  try { writeFileSync(logPath, log || "(Chrome produced no output)\n"); } catch {}
  const reason = exited
    ? "Chrome 启动后立即退出"
    : `等待 ${timeoutMs}ms 仍无法连接调试端口`;
  throw new Error(
    `${reason}（port=${port}, profile=${profile}）\n` +
    `Chrome 日志: ${logPath}\n${logTail(log) || "(无输出)"}`
  );
}

/**
 * 启动 headless Chrome 并等远程调试端口就绪，返回子进程。
 *
 * @param {object} opts
 * @param {string} opts.name      日志文件名标识（通常是脚本 id）
 * @param {number} opts.port      远程调试端口
 * @param {string} opts.profile   首选 user-data-dir
 * @param {string[]} [opts.args]  额外 Chrome 参数
 * @param {number} [opts.timeoutMs] 单次等待预算，默认 45s / SMOKE_CHROME_TIMEOUT_MS
 * @param {number} [opts.retries] 失败重试次数（换独立 profile），默认 1
 * @returns {Promise<import("node:child_process").ChildProcess>}
 */
export async function launchChrome({ name, port, profile, args = [], timeoutMs, retries = 1 }) {
  const budget = Number(process.env.SMOKE_CHROME_TIMEOUT_MS) || timeoutMs || DEFAULT_TIMEOUT_MS;
  let lastError = null;
  for (let i = 0; i <= retries; i++) {
    const attemptProfile = i === 0 ? profile : `${profile}-retry-${i}`;
    try {
      return await launchAttempt({ name, port, profile: attemptProfile, args, timeoutMs: budget });
    } catch (err) {
      lastError = err;
      // 让出端口 / 句柄给下一次尝试。
      if (i < retries) await sleep(500);
    }
  }
  throw lastError;
}
