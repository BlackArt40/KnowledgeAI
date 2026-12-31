// 生成「路由方法 × 测试文件」静态命中矩阵。
//
// 运行：pnpm exec tsx scripts/tools/route-test-matrix.ts
// 产物：scripts/tools/route-test-matrix.json（已提交、无时间戳、字典序稳定）。
// 由 src/lib/http/route-test-matrix.test.ts 校验产物与当前代码同步，并守住命中数 ratchet。
//
// 口径（诚实静态近似，不等同于运行时语句覆盖率）：
//   1. import 命中：测试直接 import 某个 route.ts；按具名导入的 HTTP 方法归到对应操作。
//   2. 请求字面量命中：测试里的请求调用/URL 构造参数（或请求数组元素）包含匹配该路由的
//      /api/... 字面量，且能从调用点识别 HTTP 方法（或该路由只有一个方法）。
// 不包含 OpenAPI 清单或纯字符串出现（避免把契约列表本身误算成测试执行），也不声称
// 未直接命中的操作没有间接覆盖（它们可能经由共享 service、helper 或页面流程触达）。

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const API_ROOT = join(REPO_ROOT, "src", "app", "api");
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const HTTP_METHOD_ORDER = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
export const MATRIX_FILE = "scripts/tools/route-test-matrix.json";

export interface RouteOperation {
  method: string;
  path: string;
  routeFile: string;
}

export interface MatrixEntry extends RouteOperation {
  testFiles: string[];
  importTests: string[];
  requestTests: string[];
}

export interface RouteTestMatrix {
  version: 1;
  generatedBy: string;
  heuristic: string;
  scannedGlobs: string[];
  summary: {
    routeFiles: number;
    operations: number;
    directlyMappedOperations: number;
    unmappedOperations: number;
    mappedPercent: number;
  };
  entries: MatrixEntry[];
  /** 未被静态直接命中；可能只被间接覆盖，也可能缺测，不能解读为已验证覆盖。 */
  unmappedOperations: Array<RouteOperation & { note: string }>;
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function repoRel(absPath: string): string {
  return toPosix(relative(REPO_ROOT, absPath));
}

function listFiles(dir: string, predicate: (rel: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out.sort();
}

function routePathOf(file: string): string {
  const rel = repoRel(file).replace(/^src\/app\//, "").replace(/\/route\.ts$/, "");
  return `/${rel}`;
}

function hasExport(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function exportedMethods(sf: ts.SourceFile): string[] {
  const methods = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || !hasExport(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && HTTP_METHODS.has(decl.name.text)) methods.add(decl.name.text);
      if (ts.isObjectBindingPattern(decl.name)) {
        for (const el of decl.name.elements) {
          if (ts.isIdentifier(el.name) && HTTP_METHODS.has(el.name.text)) methods.add(el.name.text);
        }
      }
    }
  }
  return [...methods].sort(
    (a, b) => HTTP_METHOD_ORDER.indexOf(a) - HTTP_METHOD_ORDER.indexOf(b)
  );
}

interface RouteInfo {
  absFile: string;
  routeFile: string;
  path: string;
  methods: string[];
  regex: RegExp;
  hasParams: boolean;
}

function buildRouteRegex(routePath: string): RegExp {
  const escaped = routePath
    .split("/")
    .map((seg) => {
      if (/^\[\.\.\.[^\]]+\]$/.test(seg)) return "[^?#\\s\"'`]+";
      if (/^\[[^\]]+\]$/.test(seg)) return "[^/?#\\s\"'`]+";
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return new RegExp(escaped + "(?=$|[\\s?#'`\\)\\],;&}])");
}

function collectRoutes(): RouteInfo[] {
  return listFiles(API_ROOT, (f) => f.endsWith("/route.ts")).map((file) => {
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const routePath = routePathOf(file);
    return {
      absFile: resolve(file),
      routeFile: repoRel(file),
      path: routePath,
      methods: exportedMethods(sf),
      regex: buildRouteRegex(routePath),
      hasParams: routePath.includes("["),
    };
  });
}

function collectTestFiles(): string[] {
  const out = [
    ...listFiles(join(REPO_ROOT, "src"), (f) => f.endsWith(".test.ts")),
    ...listFiles(join(REPO_ROOT, "tests"), (f) => f.endsWith(".test.ts")),
    ...listFiles(join(REPO_ROOT, "frontend", "e2e"), (f) => f.endsWith(".spec.ts")),
  ];
  return [...new Set(out)].sort();
}

function resolveImport(fromFile: string, specifier: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith("@/")) base = resolve(REPO_ROOT, "src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = resolve(dirname(fromFile), specifier);
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, join(base, "route.ts"), join(base, "index.ts")]) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  return null;
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return unwrapExpr(node.expression);
  }
  return node;
}

function httpMethodFromCall(call: ts.CallExpression | ts.NewExpression): string | null {
  let defaultGet = ts.isNewExpression(call);
  if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === "fetch") {
    defaultGet = true;
  }
  if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)) {
    const prop = call.expression.name.text.toUpperCase();
    if (HTTP_METHODS.has(prop)) return prop;
  }
  for (const arg of call.arguments ?? []) {
    const expr = unwrapExpr(arg);
    if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : "";
        if (name !== "method") continue;
        const val = unwrapExpr(prop.initializer);
        if (ts.isStringLiteral(val) && HTTP_METHODS.has(val.text.toUpperCase())) {
          return val.text.toUpperCase();
        }
      }
    }
    if (ts.isStringLiteral(arg) && HTTP_METHODS.has(arg.text)) return arg.text;
  }
  return defaultGet ? "GET" : null;
}

function isRequestCall(call: ts.CallExpression | ts.NewExpression, sf: ts.SourceFile): boolean {
  if (ts.isNewExpression(call)) return true;
  if (ts.isPropertyAccessExpression(call.expression)) {
    const prop = call.expression.name.text;
    if (HTTP_METHODS.has(prop.toUpperCase()) || prop === "request" || prop === "fetch") return true;
    // this.api(...) / client.request(...) 等封装
    if (prop === "api") return true;
  }
  const text = call.expression.getText(sf);
  const simple = text.split(".").pop() ?? text;
  if (
    ["fetch", "request", "api", "rawApi", "apiFetch", "authFetch", "req", "r"].includes(simple) ||
    /(?:request|fetch)$/i.test(simple)
  ) {
    return true;
  }
  return false;
}

function literalIsNonRequestKey(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return true;
  return false;
}

function findRequestMatches(
  node: ts.Node,
  sf: ts.SourceFile
): Array<{ text: string; method: string | null }> {
  const raw = node.getText(sf).slice(1, -1).trim();
  if (!raw.includes("/api/") || literalIsNonRequestKey(node)) return [];
  // 形如 "GET /api/x" 的是路由描述/矩阵 key，不是请求 URL 字面量。
  if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/api/.test(raw)) return [];

  let cur: ts.Node | undefined = node.parent;
  for (let depth = 0; cur && depth < 8; depth += 1, cur = cur.parent) {
    if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) {
      if (isRequestCall(cur, sf)) {
        return [{ text: raw, method: httpMethodFromCall(cur) }];
      }
    }
  }
  return [];
}

export function buildRouteTestMatrix(): RouteTestMatrix {
  const routes = collectRoutes();
  const testFiles = collectTestFiles();
  const importHits = new Map<string, Set<string>>();
  const requestHits = new Map<string, Set<string>>();
  const keyOf = (method: string, path: string) => `${method} ${path}`;

  for (const route of routes) {
    for (const method of route.methods) {
      importHits.set(keyOf(method, route.path), new Set());
      requestHits.set(keyOf(method, route.path), new Set());
    }
  }

  const staticPaths = new Set(routes.filter((r) => !r.hasParams).map((r) => r.path));

  for (const absTest of testFiles) {
    const sf = ts.createSourceFile(absTest, readFileSync(absTest, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const relTest = repoRel(absTest);

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const target = resolveImport(absTest, stmt.moduleSpecifier.text);
      const route = routes.find((r) => r.absFile === target);
      if (!route) continue;
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      let hitMethods = new Set<string>(route.methods);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const named = new Set<string>();
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const imported = el.propertyName?.text ?? el.name.text;
          if (HTTP_METHODS.has(imported)) named.add(imported);
          else {
            named.clear();
            break;
          }
        }
        if (named.size > 0) hitMethods = named;
      }
      for (const method of hitMethods) {
        importHits.get(keyOf(method, route.path))?.add(relTest);
      }
    }

    const requestLiterals: Array<{ text: string; method: string | null }> = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)
      ) {
        requestLiterals.push(...findRequestMatches(node, sf));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    for (const literal of requestLiterals) {
      const matchedRoutes = routes.filter((r) => r.regex.test(literal.text));
      const concreteStatic = matchedRoutes.filter((r) => !r.hasParams && staticPaths.has(r.path));
      const effectiveRoutes = concreteStatic.length > 0 ? concreteStatic : matchedRoutes;
      for (const route of effectiveRoutes) {
        for (const method of route.methods) {
          if (literal.method === method || (literal.method === null && route.methods.length === 1)) {
            requestHits.get(keyOf(method, route.path))?.add(relTest);
          }
        }
      }
    }
  }

  const entries: MatrixEntry[] = [];
  for (const route of routes) {
    for (const method of route.methods) {
      const key = keyOf(method, route.path);
      const imports = [...(importHits.get(key) ?? [])].sort();
      const requests = [...(requestHits.get(key) ?? [])].sort();
      const all = [...new Set([...imports, ...requests])].sort();
      entries.push({
        method,
        path: route.path,
        routeFile: route.routeFile,
        testFiles: all,
        importTests: imports,
        requestTests: requests,
      });
    }
  }

  const mapped = entries.filter((e) => e.testFiles.length > 0);
  const unmapped = entries.filter((e) => e.testFiles.length === 0);
  const routeFileCount = new Set(routes.map((r) => r.routeFile)).size;
  return {
    version: 1,
    generatedBy: "pnpm exec tsx scripts/tools/route-test-matrix.ts",
    heuristic: "static-route-import-or-http-call-literal-v1 (not runtime statement coverage)",
    scannedGlobs: ["src/**/*.test.ts", "tests/**/*.test.ts", "frontend/e2e/**/*.spec.ts"],
    summary: {
      routeFiles: routeFileCount,
      operations: entries.length,
      directlyMappedOperations: mapped.length,
      unmappedOperations: unmapped.length,
      mappedPercent: Number(((mapped.length / Math.max(1, entries.length)) * 100).toFixed(2)),
    },
    entries,
    unmappedOperations: unmapped.map((e) => ({
      method: e.method,
      path: e.path,
      routeFile: e.routeFile,
      note: "未被 import/HTTP 字面量静态规则直接命中；可能经共享 helper/service 间接覆盖，需人工核对，不等于已验证",
    })),
  };
}

export function writeRouteTestMatrix(): string {
  const out = join(REPO_ROOT, MATRIX_FILE);
  writeFileSync(out, `${JSON.stringify(buildRouteTestMatrix(), null, 2)}\n`, "utf8");
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = writeRouteTestMatrix();
  const summary = buildRouteTestMatrix().summary;
  console.log(`[route-matrix] wrote ${out}`);
  console.log(`[route-matrix] ${JSON.stringify(summary)}`);
}
