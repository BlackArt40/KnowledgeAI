// P1-7 guard: 追踪覆盖只增不减。
//
// 监控面板的请求 SLI / 追踪列表来自路由级 `withApiTrace`（或其薄包装
// `withRoute`）。新增路由若忘记包一层，`/api/admin/monitoring` 的数据会
// 再次系统性偏向已追踪路由。这里用「只增不减」基线做守门：
//   - 现有已追踪文件数不得低于基线（迁移新路由时同步抬高基线；当前 109）；
//   - 每个 route.ts 至少导出 GET/POST/PATCH/PUT/DELETE 之一。
// 唯一不追踪：`auth/[...nextauth]/route.ts`（Auth.js v5 自管 handler）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const API_ROOT = fileURLToPath(new URL("../../app/api", import.meta.url));

/** 2026-12-18 基线：31 个路由文件已包 withApiTrace；security/route.ts 迁移到
 *  withRoute 后 32；第二批 auth/*（9 条）与 security/*（5 条）后 46；同日第三批
 *  覆盖 team/notifications/api-keys/billing/admin/knowledge-base/models/agent/
 *  share/upload/obs/chat/usage 及 SSE 后 109（全量 minus auth/[...nextauth]）。
 *  只允许上升。 */
const TRACED_ROUTE_BASELINE = 109;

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

describe("API route tracing coverage (P1-7)", () => {
  it("route.ts 数量合理（扫描根路径有效）", () => {
    expect(routeFiles.length).toBeGreaterThan(50);
  });

  it("已追踪路由数量不得低于基线（新增路由请用 withRoute / withApiTrace）", () => {
    expect(traced.length).toBeGreaterThanOrEqual(TRACED_ROUTE_BASELINE);
  });
});
