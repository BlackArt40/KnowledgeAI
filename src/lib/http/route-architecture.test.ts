// 路由层静态架构门禁：所有路由保持「薄 handler + 统一入口」。
// 相比把 route.ts 纳入行覆盖率（薄路由的分支大多在 lib/service），这里用 AST
// 校验每条导出 handler 的包装、label、错误信封与鉴权入口，防止架构约束只靠注释。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const API_ROOT = join(REPO_ROOT, "src", "app", "api");
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const AUTHJS_ROUTE = "/api/auth/[...nextauth]";
const LABEL_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/api(?:\/|$)/;

/** 有意不走会话/API-key 守卫的路由（值是豁免原因；新增豁免必须写明凭据或公开语义）。 */
const PUBLIC_OR_SELF_MANAGED_ROUTES: Record<string, string> = {
  "/api/agent/public/[id]": "公开报告分享：分享开关、密码、有效期与访问次数即凭据，且先做公开限流",
  "/api/auth/2fa-enroll": "登录前强制 2FA 绑定：校验一次性 preAuthToken，不接受匿名会话",
  "/api/auth/[...nextauth]": "Auth.js v5 handlers 自管 OAuth handshake 与 session cookie",
  "/api/auth/forgot-password": "找回密码公开入口：校验账号与重置流程自身限流",
  "/api/auth/login": "账号密码登录入口本身不能要求已登录",
  "/api/auth/logout": "登出幂等清理本地会话 cookie，无需已登录守卫",
  "/api/auth/register": "注册公开入口：校验 registration 开关与注册限流",
  "/api/auth/reset-password": "密码重置凭 token 执行，要求匿名或重置令牌上下文",
  "/api/auth/verify-email": "邮箱验证凭签名 token 执行",
  "/api/auth/verify-email/resend": "重发验证邮件是公开自助入口，路由内做防枚举与限流",
  "/api/health": "负载均衡存活探针必须无需会话",
  "/api/health/db": "数据库存活探针只返回依赖健康状态",
  "/api/obs/report": "前端错误上报允许匿名，路由内限制字段长度与标签数量并由全局限流保护",
  "/api/openapi.json": "公开 OpenAPI 描述文档，不含租户数据",
  "/api/share/doc/[token]": "文档分享 token + 可选密码即凭据，并做公开分享限流",
  "/api/share/kb/[token]": "知识库分享 token + 可选密码即凭据，并做公开分享限流",
};

const GATE_CALLS = new Set([
  "authorize",
  "resolveAuth",
  "getRequestUser",
  "getRequestIdentity",
  "loadKb",
  "readInviteRequest",
]);

function listRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listRouteFiles(full));
    else if (entry.name === "route.ts") out.push(full);
  }
  return out.sort();
}

function routePathOf(file: string): string {
  const rel = relative(join(REPO_ROOT, "src", "app"), file).split(sep).join("/");
  return `/${rel.replace(/\/route\.ts$/, "")}`;
}

function hasExport(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function propertyNameText(prop: ts.ObjectLiteralElementLike): string | null {
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text;
  const name = prop.name;
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

function callName(call: ts.CallExpression): string {
  if (ts.isIdentifier(call.expression)) return call.expression.text;
  if (ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
  return "";
}

interface RouteAnalysis {
  routePath: string;
  operations: string[];
  violations: string[];
  gateCalls: string[];
  rawErrorEnvelopes: string[];
  withRouteCalls: number;
}

function analyzeRoute(file: string): RouteAnalysis {
  const sourceText = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const routePath = routePathOf(file);
  const operations: string[] = [];
  const violations: string[] = [];
  const gateCalls = new Set<string>();
  const rawErrorEnvelopes: string[] = [];
  let withRouteCalls = 0;

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || !hasExport(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isObjectBindingPattern(decl.name)) {
        if (routePath !== AUTHJS_ROUTE) {
          violations.push(`${routePath}: 非 Auth.js 路由使用解构导出 HTTP handler`);
        }
        for (const el of decl.name.elements) {
          if (ts.isIdentifier(el.name) && HTTP_METHODS.has(el.name.text)) operations.push(el.name.text);
        }
        continue;
      }
      if (!ts.isIdentifier(decl.name) || !HTTP_METHODS.has(decl.name.text)) continue;
      const method = decl.name.text;
      operations.push(method);
      const init = decl.initializer;
      if (
        !init ||
        !ts.isCallExpression(init) ||
        !ts.isIdentifier(init.expression) ||
        init.expression.text !== "withRoute"
      ) {
        violations.push(`${method} ${routePath}: 导出 handler 未直接通过 withRoute() 包装`);
        continue;
      }
      const first = init.arguments[0];
      if (!first || (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first))) {
        violations.push(`${method} ${routePath}: withRoute label 必须是字符串字面量`);
        continue;
      }
      const label = first.text;
      if (!LABEL_RE.test(label)) {
        violations.push(`${method} ${routePath}: label 格式非法 ${JSON.stringify(label)}`);
      }
      if (label !== `${method} ${routePath}`) {
        violations.push(`${method} ${routePath}: label ${JSON.stringify(label)} 与导出方法/文件路径不一致`);
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = callName(node);
      if (name === "withRoute") withRouteCalls += 1;
      if (GATE_CALLS.has(name)) gateCalls.add(name);
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? `${node.expression.expression.getText(sf)}.${node.expression.name.text}`
        : node.expression.getText(sf);
      if (callee === "NextResponse.json" || callee === "Response.json") {
        const first = node.arguments[0];
        if (first && ts.isObjectLiteralExpression(first)) {
          const props = first.properties.map(propertyNameText);
          if (props.includes("error")) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            rawErrorEnvelopes.push(`${routePath}:${line} 手写 error 响应信封（请用 apiError()）`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  operations.sort();
  return {
    routePath,
    operations,
    violations,
    gateCalls: [...gateCalls].sort(),
    rawErrorEnvelopes,
    withRouteCalls,
  };
}

const analyses = listRouteFiles(API_ROOT).map(analyzeRoute);

describe("route static architecture guard", () => {
  it("wraps every exported HTTP handler in withRoute with an exact METHOD /api/... label", () => {
    expect(analyses.length).toBeGreaterThanOrEqual(99);
    const violations: string[] = [];
    for (const route of analyses) {
      expect(route.operations.length, route.routePath).toBeGreaterThan(0);
      violations.push(...route.violations);
      const expectedWrappers = route.routePath === AUTHJS_ROUTE ? 0 : route.operations.length;
      if (route.withRouteCalls !== expectedWrappers) {
        violations.push(
          `${route.routePath}: withRoute 调用数 ${route.withRouteCalls} != 导出方法数 ${expectedWrappers}`
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("uses apiError() helpers instead of hand-written { error } JSON envelopes", () => {
    expect(analyses.flatMap((r) => r.rawErrorEnvelopes)).toEqual([]);
  });

  it("uses a recognized auth gate or an explicit public/self-managed exemption", () => {
    const violations: string[] = [];
    const exemptSeen = new Set<string>();
    for (const route of analyses) {
      const reason = PUBLIC_OR_SELF_MANAGED_ROUTES[route.routePath];
      if (reason !== undefined) {
        exemptSeen.add(route.routePath);
        if (!reason.trim()) violations.push(`${route.routePath}: 豁免原因不能为空`);
        if (route.gateCalls.length > 0) {
          violations.push(`${route.routePath}: 已使用 ${route.gateCalls.join(", ")}，应移除过期豁免`);
        }
        continue;
      }
      if (route.gateCalls.length === 0) {
        violations.push(`${route.routePath}: 未识别到鉴权/租户入口，且不在公开豁免表中`);
      }
    }
    for (const key of Object.keys(PUBLIC_OR_SELF_MANAGED_ROUTES)) {
      if (!exemptSeen.has(key)) violations.push(`${key}: 豁免表指向不存在的路由`);
    }
    expect(violations).toEqual([]);
  });
});
