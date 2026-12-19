// 架构守卫（健康检查 2026-12-08，2026-12-18 P1-3 收尾后基线归零）：src/lib 的
// **静态** import 图不允许出现任何模块环（跨层回边走动态 import() / 依赖注入 /
// 独立顶层模块）。基线为空，新增环直接失败。
//
// 只统计静态 import：动态 `import()` 是惰性依赖，`import type` 编译后被擦除，
// 两者都不构成运行时环。
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const LIB_DIR = fileURLToPath(new URL(".", import.meta.url));

/**
 * 基线为空（2026-12-18 P1-3 完成）：静态 import 图已无任何模块环。
 *
 * 拆环记录：2026-12-08 为 17 模块 SCC → 2026-12-18 首批拆出 kg/admin/agent/queue
 * 剩 13 模块 → 本批去掉最后两类回边后归零：
 *   - db → 领域 store：db/hydrate/* 的 5 个水合辅助调用
 *     （hydrateSecurityState / markNotificationsHydrated / hydrateUserUsage +
 *      hydrateWorkspaceUsage / mergeApiKeyRow / hydrateInviteReservation）
 *     改为函数内动态 import()，与 hydrateFromDb 既有的 kb/rag 动态导入同模式
 *     （动态 import 是惰性依赖，不计入静态图）。
 *   - security → auth / chat：jti 黑名单抽到独立顶层模块 lib/jti-blacklist.ts
 *     （auth/session.ts 与 auth/jti-shared.ts 仅兼容再导出）；
 *     runRetentionCleanup 里对 chat/store 的调用改为动态 import。
 * 此后 12 个领域模块的相对边为 DAG（chat → kb/rag/billing/team/auth/models/apikeys → … → db）。
 * 基线为空 = 禁止新增任何环；需要跨层调用时请用动态 import() / 依赖注入，
 * 不要扩充这个集合。
 */
const BASELINE_CYCLE_MEMBERS = new Set<string>();

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listSourceFiles(full, out);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function moduleOf(file: string): string {
  return relative(LIB_DIR, file).split(sep)[0];
}

/** 静态 import 的目标说明符（剔除动态 import() 与 import type）。 */
function staticImportSpecifiers(source: string): string[] {
  const withoutDynamic = source.replace(/import\(\s*["'][^"']+["']\s*\)/g, "");
  const withoutTypeOnly = withoutDynamic.replace(
    /import\s+type\s+[^;]*?from\s+["'][^"']+["']/g,
    ""
  );
  const specs: string[] = [];
  const re = /(?:from\s+|import\s+)["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(withoutTypeOnly))) specs.push(match[1]);
  return specs;
}

function resolveSpecifier(fromFile: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("@/lib/")) base = join(LIB_DIR, spec.slice("@/lib/".length));
  else if (spec.startsWith(".")) base = resolve(dirname(fromFile), spec);
  if (!base) return null;
  for (const candidate of [`${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function buildModuleGraph(): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const file of listSourceFiles(LIB_DIR)) {
    const from = moduleOf(file);
    if (!graph.has(from)) graph.set(from, new Set());
    for (const spec of staticImportSpecifiers(readFileSync(file, "utf8"))) {
      const target = resolveSpecifier(file, spec);
      if (!target) continue;
      const to = moduleOf(target);
      if (to !== from) graph.get(from)!.add(to);
    }
  }
  return graph;
}

/** Tarjan 强连通分量（只返回规模 > 1 的）。 */
function findCycles(graph: Map<string, Set<string>>): string[][] {
  let index = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indexOf = new Map<string, number>();
  const lowOf = new Map<string, number>();
  const cycles: string[][] = [];

  const strongConnect = (node: string): void => {
    indexOf.set(node, index);
    lowOf.set(node, index);
    index++;
    stack.push(node);
    onStack.add(node);

    for (const next of graph.get(node) ?? []) {
      if (!indexOf.has(next)) {
        strongConnect(next);
        lowOf.set(node, Math.min(lowOf.get(node)!, lowOf.get(next)!));
      } else if (onStack.has(next)) {
        lowOf.set(node, Math.min(lowOf.get(node)!, indexOf.get(next)!));
      }
    }

    if (lowOf.get(node) === indexOf.get(node)) {
      const component: string[] = [];
      let popped: string;
      do {
        popped = stack.pop()!;
        onStack.delete(popped);
        component.push(popped);
      } while (popped !== node);
      if (component.length > 1) cycles.push(component);
    }
  };

  for (const node of graph.keys()) if (!indexOf.has(node)) strongConnect(node);
  return cycles;
}

describe("module dependency guard", () => {
  const graph = buildModuleGraph();
  const cycles = findCycles(graph);

  it("静态 import 图仍然覆盖到全部模块（守卫本身没失效）", () => {
    expect(graph.size).toBeGreaterThan(30);
  });

  it("不引入新的模块环：环成员必须是基线内的模块", () => {
    const intruders = cycles
      .flat()
      .filter((mod) => !BASELINE_CYCLE_MEMBERS.has(mod));
    expect(intruders).toEqual([]);
  });

  it("环成员与基线一致（拆环收紧时同步更新基线，禁止残留陈旧成员）", () => {
    // 与上一用例互补：上一用例只拦"新增环成员"，这一用例同时拦"基线里
    // 已经不在环内的陈旧成员"——拆环后必须把基线一起收紧，否则基线会腐烂。
    const members = cycles.flat().sort();
    expect(members).toEqual([...BASELINE_CYCLE_MEMBERS].sort());
  });

  it("拆环后的分层契约：db 不静态依赖领域 store，security 不静态依赖 auth/chat", () => {
    // 基线为空已能拦住重引入的环；这条用例直接锁住本批拆环的回边，
    // 报错信息比"某个模块进入 SCC"更具体。
    const domainModules = [
      "team", "security", "auth", "notifications", "billing", "apikeys",
      "chat", "kb", "rag", "llm", "models", "workspace",
    ];
    expect([...(graph.get("db") ?? [])].filter((m) => domainModules.includes(m))).toEqual([]);
    expect([...(graph.get("security") ?? [])].filter((m) => m === "auth" || m === "chat")).toEqual([]);
  });

  it("auth/policy 保持纯粹：没有静态 runtime import（仅允许 import type）", () => {
    // P1-3：策略模块不得重新依赖 store/db；数据由调用方解析后传入。
    const src = readFileSync(join(LIB_DIR, "auth/policy.ts"), "utf8");
    expect(staticImportSpecifiers(src)).toEqual([]);
  });
});
