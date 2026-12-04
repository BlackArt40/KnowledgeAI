// 非终态文档回源的退避窗口与并发去重（2026-12-04 观测后的收敛）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadDocFromDb = vi.hoisted(() => vi.fn(async (_docId: string) => true));
vi.mock("@/lib/db/hydrate/load", () => ({ loadDocFromDb }));

import { refreshDocsWithBackoff, resetDocRefreshThrottle } from "@/lib/db/hydrate/refresh";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  loadDocFromDb.mockClear();
  resetDocRefreshThrottle();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("refreshDocsWithBackoff", () => {
  it("首次遇到非终态文档立即回源，多个文档各查一次", async () => {
    await refreshDocsWithBackoff(["doc_a", "doc_b"]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(2);
    expect(loadDocFromDb).toHaveBeenCalledWith("doc_a");
    expect(loadDocFromDb).toHaveBeenCalledWith("doc_b");
  });

  it("同一次请求里重复的文档 id 只回源一次", async () => {
    await refreshDocsWithBackoff(["doc_a", "doc_a"]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(1);
  });

  it("退避窗口内跳过，窗口过后恢复且每次翻倍", async () => {
    await refreshDocsWithBackoff(["doc_a"]); // t=0, 窗口 1000
    expect(loadDocFromDb).toHaveBeenCalledTimes(1);

    vi.setSystemTime(600);
    await refreshDocsWithBackoff(["doc_a"]); // 600 < 1000 -> 跳过
    expect(loadDocFromDb).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_000);
    await refreshDocsWithBackoff(["doc_a"]); // 1000 >= 1000 -> 回源，窗口翻倍到 2000
    expect(loadDocFromDb).toHaveBeenCalledTimes(2);

    vi.setSystemTime(2_500);
    await refreshDocsWithBackoff(["doc_a"]); // 1500 < 2000 -> 跳过
    expect(loadDocFromDb).toHaveBeenCalledTimes(2);

    vi.setSystemTime(3_000);
    await refreshDocsWithBackoff(["doc_a"]); // 2000 >= 2000 -> 回源
    expect(loadDocFromDb).toHaveBeenCalledTimes(3);
  });

  it("退避窗口上限 10s", async () => {
    await refreshDocsWithBackoff(["doc_a"]);
    // 连续触发把窗口顶到上限：1s -> 2s -> 4s -> 8s -> 10s
    for (const t of [1_000, 3_000, 7_000, 15_000, 25_000]) {
      vi.setSystemTime(t);
      await refreshDocsWithBackoff(["doc_a"]);
    }
    const callsAfterWarmup = loadDocFromDb.mock.calls.length;

    vi.setSystemTime(34_000); // 距上次 9s < 10s -> 跳过
    await refreshDocsWithBackoff(["doc_a"]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(callsAfterWarmup);

    vi.setSystemTime(35_000); // 距上次 10s -> 回源
    await refreshDocsWithBackoff(["doc_a"]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(callsAfterWarmup + 1);
  });

  it("并发请求共用同一个在途查询", async () => {
    let release: (value: boolean) => void = () => {};
    loadDocFromDb.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { release = resolve; })
    );

    const first = refreshDocsWithBackoff(["doc_a"]);
    const second = refreshDocsWithBackoff(["doc_a"]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(1);

    release(true);
    await Promise.all([first, second]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(1);
  });

  it("查询失败不阻塞后续回源（不抛给调用方）", async () => {
    loadDocFromDb.mockRejectedValueOnce(new Error("db down"));
    await expect(refreshDocsWithBackoff(["doc_a"])).resolves.toBeUndefined();
    vi.setSystemTime(1_000);
    await refreshDocsWithBackoff(["doc_a"]);
    expect(loadDocFromDb).toHaveBeenCalledTimes(2);
  });
});
