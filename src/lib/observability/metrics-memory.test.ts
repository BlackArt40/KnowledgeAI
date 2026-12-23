// ADR-0001 量化：水合耗时/行数与跨进程回源统计的纯函数测试。
import { beforeEach, describe, expect, it } from "vitest";
import { getMetricsSnapshot, recordHydrate, recordStaleRead, resetMetrics } from "@/lib/observability/metrics";

beforeEach(() => resetMetrics());

describe("memory metrics", () => {
  it("记录水合耗时与载入行数（均值、最近一次）", () => {
    recordHydrate(120, true, 42);
    recordHydrate(80, true, 10);
    const h = getMetricsSnapshot().memory.hydrate;
    expect(h.runs).toBe(2);
    expect(h.ok).toBe(2);
    expect(h.failed).toBe(0);
    expect(h.avgMs).toBe(100);
    expect(h.lastDurationMs).toBe(80);
    expect(h.lastRows).toBe(10);
    expect(h.lastAt).toBeTypeOf("number");
  });

  it("水合失败也计入次数，不写入行数", () => {
    recordHydrate(30, false);
    const h = getMetricsSnapshot().memory.hydrate;
    expect(h.runs).toBe(1);
    expect(h.failed).toBe(1);
    expect(h.lastRows).toBeNull();
  });

  it("跨进程回源按 kind 聚合调用数/未命中数/平均耗时，并按调用数排序", () => {
    recordStaleRead("kb", 8, true);
    recordStaleRead("kb", 12, false);
    recordStaleRead("task", 4, true);
    const rows = getMetricsSnapshot().memory.staleReads;
    // calls = 回源调用总数，misses = 其中 DB 也查不到的；是包含关系，不互补。
    expect(rows[0]).toEqual({ kind: "kb", calls: 2, misses: 1, avgMs: 10 });
    expect(rows[1]).toEqual({ kind: "task", calls: 1, misses: 0, avgMs: 4 });
    expect(rows[0].calls - rows[0].misses).toBe(1);
  });
});
