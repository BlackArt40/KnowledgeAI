// 校验已提交的 route × test-hit 矩阵与当前路由/测试保持同步，并守住直接命中 ratchet。
// 注意：矩阵是静态启发式映射（import 或请求字面量），不是运行时覆盖率，也不能证明
// 未命中操作完全没有间接覆盖；诚实清单见 JSON 的 unmappedOperations。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildRouteTestMatrix,
  type MatrixEntry,
  type RouteTestMatrix,
} from "../../../scripts/tools/route-test-matrix";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MATRIX_ABS = join(REPO_ROOT, "scripts", "tools", "route-test-matrix.json");

/** Ratchet：2026-12-31 初版矩阵实测 90/137 操作被直接命中（65.69%）。只升不降。 */
const MIN_DIRECTLY_MAPPED_OPERATIONS = 90;

const keyOf = (entry: Pick<MatrixEntry, "method" | "path">) => `${entry.method} ${entry.path}`;

describe("route × test-hit matrix", () => {
  const committed = JSON.parse(readFileSync(MATRIX_ABS, "utf8")) as RouteTestMatrix;
  const current = buildRouteTestMatrix();

  it("is in sync with current route exports and test files (regenerate via tsx script)", () => {
    expect(committed).toEqual(current);
  });

  it("never silently drops directly mapped operations and reports honest totals", () => {
    expect(current.summary.operations).toBe(current.entries.length);
    expect(current.summary.routeFiles).toBeGreaterThanOrEqual(99);
    expect(current.summary.directlyMappedOperations).toBeGreaterThanOrEqual(
      MIN_DIRECTLY_MAPPED_OPERATIONS
    );
    expect(current.summary.directlyMappedOperations + current.summary.unmappedOperations).toBe(
      current.summary.operations
    );
    expect(current.summary.mappedPercent).toBe(
      Number(
        ((current.summary.directlyMappedOperations / current.summary.operations) * 100).toFixed(2)
      )
    );

    const unmappedFromEntries = current.entries.filter((e) => e.testFiles.length === 0).map(keyOf);
    const unmappedListed = current.unmappedOperations.map(keyOf);
    expect(unmappedListed).toEqual(unmappedFromEntries);
    for (const item of current.unmappedOperations) expect(item.note).toBeTruthy();
  });

  it("maps only real test files with consistent signals and avoids metadata-list false hits", () => {
    const keys = current.entries.map(keyOf);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain("PATCH /api/team/members/[id]");

    for (const entry of current.entries) {
      const union = [...new Set([...entry.importTests, ...entry.requestTests])].sort();
      expect(entry.testFiles).toEqual(union);
      for (const file of entry.testFiles) {
        expect(
          file.startsWith("src/") || file.startsWith("tests/") || file.startsWith("frontend/e2e/"),
          file
        ).toBe(true);
        expect(existsSync(join(REPO_ROOT, file)), file).toBe(true);
      }
    }

    const byKey = new Map(current.entries.map((e) => [keyOf(e), e]));
    expect(byKey.get("GET /api/knowledge-base/[id]/graph")?.testFiles).toContain(
      "tests/integration/api.test.ts"
    );
    expect(byKey.get("GET /api/workspaces/members")?.testFiles).toContain(
      "src/lib/workspace/members-route.test.ts"
    );
    // isRateLimitExempt("/api/workspaces/members", "PATCH") 是代理规则单测，不是 HTTP 请求。
    expect(byKey.get("PATCH /api/workspaces/members")?.testFiles).not.toContain(
      "src/lib/http/proxy-rules.test.ts"
    );
    // OpenAPI INTERNAL_ROUTES 键列表本身不算请求命中。
    expect(byKey.get("GET /api/models")?.testFiles).not.toContain(
      "src/lib/openapi/contract.test.ts"
    );
  });
});
