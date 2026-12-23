#!/usr/bin/env node
// 符号级死代码体检：找出「导出了但全仓没人用」的运行时符号。
//
// 判定只按符号名做文本匹配（不做 TS 类型分析），刻意保持零依赖、可秒级跑完；
// 因此它给的是**线索**，删除前仍需按报告里的三种桶人工确认一次。
//
// 三桶：
//   可删        全仓零引用，且本文件内也没用到         → 直接删函数
//   可收回 export 全仓零引用，但本文件内部在用         → 去掉 export 关键字
//   仅测试引用   生产代码零引用，只有 *.test.ts / tests / scripts/smoke 在引
//                → 默认折叠（多为测试探针与「生产由同文件包装器调用」的纯函数）
//
// 不覆盖：类型导出（interface / type）默认跳过——它们是模块契约的一部分，
// 删了只会让契约变窄；`--include-types` 可一并列出。也不覆盖 export { a, b }
// 以外的动态用法（如 `export * from`），这类请直接看文件。
//
// 用法：
//   node scripts/local/dead-exports.mjs                 # 人类可读报告
//   node scripts/local/dead-exports.mjs --all           # 展开「仅测试引用」逐条列表
//   node scripts/local/dead-exports.mjs --include-types # 连类型导出一起扫
//   node scripts/local/dead-exports.mjs --strict        # 有「可删」或「可收回 export」时退出码 1
//   node scripts/local/dead-exports.mjs --json          # 机器可读（配合 --strict）
import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = new Set(process.argv.slice(2));
const SHOW_ALL = args.has("--all");
const INCLUDE_TYPES = args.has("--include-types");
const STRICT = args.has("--strict");
const JSON_OUT = args.has("--json");

// 定义文件：只看业务代码。Next 的 app 路由 / instrumentation / worker 入口由框架
// 按约定加载（GET/POST/register 不是被 import 的），扫进来全是假阳性。
const DEF_DIRS = ["src", "packages/shared/src"];
const DEF_SKIP_PREFIX = [/^src[\\/]app[\\/]/, /^src[\\/]instrumentation/, /^src[\\/]worker\.ts$/];

// 引用语料：全仓（含前端 Vue、脚本、CI 配置）——少扫一处就会把真在用的符号误报成死代码。
const CORPUS_EXT = new Set([".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs", ".vue", ".yml", ".yaml"]);
const SKIP_DIRS = new Set([
  "node_modules", ".next", ".git", "coverage", "dist", "build",
  "playwright-report", "test-results", ".vitepress",
]);
const TEST_PATH_RE = /\.test\.ts$|\.spec\.ts$|[\\/]tests[\\/]|[\\/]e2e[\\/]|[\\/]scripts[\\/]smoke[\\/]/;

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (p.includes(join("public", "vendor"))) continue;
      walk(p, out);
    } else {
      out.push(p);
    }
  }
}

const files = [];
walk(root, files);
const rel = (f) => relative(root, f);

const corpus = [];
for (const f of files) {
  if (!CORPUS_EXT.has(extname(f))) continue;
  try {
    corpus.push({ f, src: readFileSync(f, "utf-8") });
  } catch {
    // 无权限 / 非常规文件，跳过
  }
}

const isDefFile = ({ f }) => {
  const r = rel(f);
  if (extname(f) !== ".ts" && extname(f) !== ".mts") return false;
  if (/\.test\.ts$|\.spec\.ts$|\.d\.ts$/.test(f)) return false;
  if (!DEF_DIRS.some((d) => r === d || r.startsWith(d + "/") || r.startsWith(d + "\\"))) return false;
  return !DEF_SKIP_PREFIX.some((re) => re.test(r));
};

const RUNTIME_DECL =
  /^export\s+(?:async\s+)?(?:function|const|let|class|enum)\s+([A-Za-z_$][\w$]*)/gm;
const TYPE_DECL = /^export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_LIST = /^export\s*\{([^}]*)\}/gm;

function declaredNames(src) {
  const runtime = new Set();
  const types = new Set();
  for (const m of src.matchAll(RUNTIME_DECL)) runtime.add(m[1]);
  for (const m of src.matchAll(TYPE_DECL)) types.add(m[1]);
  for (const m of src.matchAll(EXPORT_LIST)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      // 类型导出的列表形式无法从文本区分，归到运行时桶会制造噪声，故两边都记一份
      runtime.add(name);
      types.add(name);
    }
  }
  for (const m of src.matchAll(TYPE_DECL)) runtime.delete(m[1]);
  return { runtime, types };
}

/** 统计符号在语料里的引用：剔除定义文件本身，并按生产 / 测试分流。 */
function references(name) {
  const re = new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`, "g");
  let prod = 0;
  let test = 0;
  for (const o of corpus) {
    if (o.f === currentFile) continue;
    const hits = (o.src.match(re) || []).length;
    if (!hits) continue;
    if (TEST_PATH_RE.test(o.f)) test += hits;
    else prod += hits;
  }
  return { prod, test };
}

let currentFile = "";

const buckets = { deletable: [], narrowable: [], testOnly: [] };

for (const entry of corpus) {
  if (!isDefFile(entry)) continue;
  currentFile = entry.f;
  const { runtime, types } = declaredNames(entry.src);
  const scan = INCLUDE_TYPES ? new Set([...runtime, ...types]) : runtime;
  const lines = entry.src.split("\n");

  for (const name of scan) {
    if (name.length < 4) continue; // 太短的名字（如 uid）匹配噪声过大
    const { prod, test } = references(name);
    if (prod > 0) continue;
    const intraFile = lines.some(
      (l, i) =>
        new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`).test(l) &&
        !new RegExp(
          `^export\\s+(?:async\\s+)?(?:function|const|let|class|enum|interface|type)\\s+${name}\\b`
        ).test(l)
        && !/^export\s*\{/.test(lines[i])
    );
    const row = { name, file: rel(entry.f), intraFile, test };
    if (test > 0) buckets.testOnly.push(row);
    else if (intraFile) buckets.narrowable.push(row);
    else buckets.deletable.push(row);
  }
}

const byName = (a, b) => a.name.localeCompare(b.name);
for (const k of Object.keys(buckets)) buckets[k].sort(byName);

if (JSON_OUT) {
  console.log(JSON.stringify(buckets, null, 2));
} else {
  console.log("P3 死代码体检（符号级，只看运行时导出）");
  console.log(`定义：${DEF_DIRS.join(" + ")}（排除 *.test.ts / src/app/** / instrumentation / worker）`);
  console.log(`语料：${corpus.length} 个文件（ts/tsx/mts/mjs/js/cjs/vue/yml，跳过 node_modules/.next/dist/coverage）\n`);

  const printBucket = (title, rows, hint) => {
    console.log(`${title}：${rows.length}`);
    for (const r of rows) console.log(`  ${r.name.padEnd(32)} ${r.file}`);
    if (rows.length) console.log(`  → ${hint}\n`);
    else console.log("");
  };

  printBucket("可删（全仓零引用，本文件内也没用到）", buckets.deletable, "整段删除；删完跑 tsc / lint / test:unit");
  printBucket("可收回 export（只在本文件内使用）", buckets.narrowable, "去掉 export 关键字，把入口收窄到真实 API");

  if (SHOW_ALL) {
    printBucket(
      "仅测试 / 冒烟脚本引用（默认折叠）",
      buckets.testOnly,
      "确认是测试探针或「生产由同文件包装器调用」后再决定"
    );
  } else {
    console.log(`仅测试 / 冒烟脚本引用：${buckets.testOnly.length}（--all 展开；多为测试探针，通常不动）\n`);
  }
  console.log("提示：删除前先看一眼符号是否被动态引用（字符串拼接的模块路径不在本脚本覆盖范围内）。");
}

if (STRICT && (buckets.deletable.length > 0 || buckets.narrowable.length > 0)) {
  if (!JSON_OUT) {
    console.error(
      `\n--strict：存在 ${buckets.deletable.length} 个可删除 / ${buckets.narrowable.length} 个可收回 export 符号，退出码 1`
    );
  }
  process.exit(1);
}
