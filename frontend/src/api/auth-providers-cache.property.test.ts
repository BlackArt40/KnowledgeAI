// 属性测试（PR #196 bug）：OAuth providers 探测的模块级缓存不变量。
//
// 不变量：
//   1. 成功路径：任意并发/串行调用次数下，底层 /api/auth/providers 只打一次
//      （修复前每次登录页加载都探测，匿名 IP 限流 20/min，连续失败即撞 429）。
//   2. 失败不缓存：失败后缓存清空，后续调用会重试（限流窗口过后可恢复）。
import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("./client", () => ({
  api: { get: mocks.get, post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

/** 每轮取一份全新的模块实例（重置模块级 oauthProvidersCache）。 */
async function freshAuth() {
  vi.resetModules();
  return await import("./auth");
}

describe("fetchOAuthProviders cache property", () => {
  it("∀ n：并发 n 次调用只打一次接口，且 n 个结果一致", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 15 }), async (n) => {
        const { fetchOAuthProviders } = await freshAuth();
        mocks.get.mockReset();
        mocks.get.mockResolvedValue({ github: {}, google: {} });

        const results = await Promise.all(
          Array.from({ length: n }, () => fetchOAuthProviders())
        );

        expect(mocks.get).toHaveBeenCalledTimes(1);
        expect(mocks.get).toHaveBeenCalledWith("/api/auth/providers");
        for (const r of results) expect(r).toEqual(["github", "google"]);
      }),
      { numRuns: 25 }
    );
  });

  it("∀ n：成功后缓存常驻——后续任意次调用零请求", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async (n) => {
        const { fetchOAuthProviders } = await freshAuth();
        mocks.get.mockReset();
        mocks.get.mockResolvedValue({ github: {} });

        await fetchOAuthProviders(); // 首次填充缓存
        mocks.get.mockClear(); // 只统计后续调用

        const rest = await Promise.all(
          Array.from({ length: n }, () => fetchOAuthProviders())
        );

        expect(mocks.get).not.toHaveBeenCalled();
        for (const r of rest) expect(r).toEqual(["github"]);
      }),
      { numRuns: 25 }
    );
  });

  it("∀ n：串行失败 n 次会重试 n 次（失败不缓存），每次返回空数组", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
        const { fetchOAuthProviders } = await freshAuth();
        mocks.get.mockReset();
        mocks.get.mockRejectedValue(new Error("429 rate limited"));

        for (let i = 0; i < n; i += 1) {
          await expect(fetchOAuthProviders()).resolves.toEqual([]);
        }

        expect(mocks.get).toHaveBeenCalledTimes(n);
      }),
      { numRuns: 15 }
    );
  });
});
