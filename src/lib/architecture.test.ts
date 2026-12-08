// 架构守卫（健康检查 2026-12-08）：src/lib 的**静态** import 图不允许出现新的
// 模块环。现有基线是 ADR-0001「内存读真源 + 写穿 DB」带来的结构性双向依赖
// （db ↔ 各 store），短期不拆；但只要有人再引入新的环，这个测试就会失败。
//
// 只统计静态 import：动态 `import()` 是惰性依赖，`import type` 编译后被擦除，
// 两者都不构成运行时环。
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const LIB_DIR = fileURLToPath(new URL(".", import.meta.url));

/**
 * 已知环成员（2026-12-08 实测的 17 模块强连通分量）。
 * 允许变少（有人拆环），不允许变多（新增环会让测试失败）。
 */
const BASELINE_CYCLE_MEMBERS = new Set([
  "db", "team", "security", "auth", "admin", "notifications", "billing", "apikeys",
  "chat", "kb", "rag", "llm", "models", "queue", "agent", "kg", "workspace",
]);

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

  it("环的数量不增加（基线：一个 17 模块的大环）", () => {
    expect(cycles.length).toBeLessThanOrEqual(1);
  });
});
