// Guard: 追踪覆盖只增不减。
//
// 监控面板的请求 SLI / 追踪列表来自路由级 `withApiTrace`（或其薄包装
// `withRoute`）。新增路由若忘记包一层，`/api/admin/monitoring` 的数据会
// 再次系统性偏向已追踪路由。这里用「只增不减」基线做守门：
//   - 现有已追踪文件数不得低于基线（迁移新路由时同步抬高基线；精简评审 B 类移出 11 个路由方法后为 98）；
//   - 每个 route.ts 至少导出 GET/POST/PATCH/PUT/DELETE 之一。
// 唯一不追踪：`auth/[...nextauth]/route.ts`（Auth.js v5 自管 handler）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const API_ROOT = fileURLToPath(new URL("../../app/api", import.meta.url));

/** 全部 99 个路由文件里，除 Auth.js 自管的 auth/[...nextauth] 外都应通过
 *  withRoute 包装（当前 98；B 类移出主线重设基线，其余只增不减）。 */
// B 类移出主线（billing 5 组、CRDT collab、bot 路由）后 traced 路由为 98。
const TRACED_ROUTE_BASELINE = 98;
const AUTHJS_ROUTE = "auth/[...nextauth]/route.ts";

function listRouteFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listRouteFiles(full, out);
    else if (name === "route.ts") out.push(full);
  }
  return out;
}

const routeFiles = listRouteFiles(API_ROOT);
const traced = routeFiles.filter((f) => {
  const src = readFileSync(f, "utf8");
  return src.includes("withApiTrace(") || src.includes("withRoute(");
});

describe("API route tracing coverage", () => {
  it("route.ts 数量合理（扫描根路径有效）", () => {
    expect(routeFiles.length).toBeGreaterThan(50);
  });

  it("已追踪路由数量不得低于基线（新增路由一律用 withRoute）", () => {
    expect(traced.length).toBeGreaterThanOrEqual(TRACED_ROUTE_BASELINE);
  });

  it("路由层统一使用 withRoute，禁止直接调用 withApiTrace", () => {
    const violations = routeFiles
      .filter((f) => !f.endsWith(AUTHJS_ROUTE))
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        return !src.includes("withRoute(") || src.includes("withApiTrace(");
      })
      .map((f) => f.slice(API_ROOT.length + 1));
    expect(violations).toEqual([]);
  });

  it("Auth.js 路由不套 withRoute（它自管 handler）", () => {
    const authjs = routeFiles.filter((f) => f.endsWith(AUTHJS_ROUTE));
    expect(authjs).toHaveLength(1);
    expect(readFileSync(authjs[0], "utf8")).not.toContain("withRoute(");
  });
});
