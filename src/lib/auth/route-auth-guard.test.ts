// Guard: API routes must use the shared authorization entry points instead of
// inlining role arrays / role-tier helpers. Keeps the policy single source
// (`authorize` + `src/lib/auth/policy.ts`) from drifting back into routes.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const API_ROOT = fileURLToPath(new URL("../../app/api", import.meta.url));

function listRouteFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listRouteFiles(full, out);
    else if (name === "route.ts") out.push(full);
  }
  return out;
}

/** Strip comments so doc examples (e.g. "never hardcode [...]") don't trip the guard. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const ROUTE_FILES = listRouteFiles(API_ROOT);

describe("route authorization guard", () => {
  it("no inline role arrays / role-tier helpers in route handlers", () => {
    const violations: string[] = [];
    const rules: Array<[RegExp, string]> = [
      [/\[\s*["'](?:owner|admin|editor|viewer)["']/, "inline role array"],
      [/\.includes\([^)]*\.role\s*\)/, "role.includes() authorization check"],
      [/\brequireRole(?:Jwt)?\b/, "legacy requireRole helper"],
      [/\brequireApiKeyScope\b/, "legacy requireApiKeyScope (use authorize)"],
    ];
    for (const file of ROUTE_FILES) {
      const code = stripComments(readFileSync(file, "utf8"));
      const rel = file.slice(API_ROOT.length + 1);
      for (const [re, label] of rules) {
        const m = code.match(re);
        if (m) violations.push(`${rel}: ${label} (${m[0]})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("routes use authorize() for API-key scopes / permission gates", () => {
    const routeCode = ROUTE_FILES.map((f) => stripComments(readFileSync(f, "utf8"))).join("\n");
    // The shared helper exists and is actually used by public + admin routes.
    expect(routeCode.match(/\bauthorize\(/g)?.length ?? 0).toBeGreaterThanOrEqual(20);
  });

  it("member-management routes do not bypass authorize() via getRequestUser()+can()", () => {
    // 原 team/members/[id] 的越权绕过在 C1 合并成员接口后迁入此文件；不能只靠
    // 全局 authorize 调用计数掩盖局部绕过。
    const memberRoutes = ROUTE_FILES.filter((f) =>
      f.slice(API_ROOT.length + 1).endsWith("members/route.ts")
    );
    expect(memberRoutes.map((f) => f.slice(API_ROOT.length + 1))).toContain(
      "workspaces/members/route.ts"
    );
    const violations: string[] = [];
    for (const file of memberRoutes) {
      const rel = file.slice(API_ROOT.length + 1);
      const code = stripComments(readFileSync(file, "utf8"));
      if (!/\bauthorize\s*\(/.test(code)) violations.push(`${rel}: missing authorize()`);
      if (/\bgetRequestUser\s*\(/.test(code)) {
        violations.push(`${rel}: uses getRequestUser() instead of authorize()`);
      }
    }
    expect(violations).toEqual([]);
  });
});
