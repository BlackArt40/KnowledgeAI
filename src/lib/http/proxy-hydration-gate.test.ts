import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/db/hydrate", () => ({
  getHydrationSnapshot: vi.fn(),
  startBackgroundHydration: vi.fn(),
}));
vi.mock("@/lib/storage/cleanup", () => ({ startCleanupTimer: vi.fn() }));
vi.mock("@/lib/observability/log-edge", () => ({ logEdge: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(async () => ({ allowed: true, limit: 100, remaining: 99, resetAt: Date.now() + 60_000 })),
  getRateLimitLimits: vi.fn(() => ({ anon: 30, base: 120, key: 600 })),
}));

import { proxy } from "../../proxy";
import { getHydrationSnapshot, startBackgroundHydration } from "@/lib/db/hydrate";
import { rateLimit } from "@/lib/rate-limit";

const snapMock = vi.mocked(getHydrationSnapshot);
const kickMock = vi.mocked(startBackgroundHydration);

function req(path: string, method = "GET", headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(new URL(`http://localhost:3000${path}`), { method, headers });
}

function snap(overrides: Partial<ReturnType<typeof getHydrationSnapshot>> = {}) {
  return {
    state: "running" as const,
    ready: false,
    required: true,
    attempt: 1,
    startedAt: Date.now(),
    finishedAt: null,
    durationMs: null,
    retryAfterMs: 0,
    lastError: null,
    counts: {},
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  snapMock.mockReturnValue(snap());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("proxy hydration readiness gate (P1-2)", () => {
  it("never awaits hydration; returns 503 + Retry-After + trace/CORS while running and kicks prewarm", async () => {
    vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://app.example");
    const res = await proxy(req("/api/knowledge-base", "GET", {
      "x-trace-id": "trace-hydrate-001",
      origin: "https://app.example",
    }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("service_unavailable");
    expect(body.retryAfter).toBe(2);
    expect(res.headers.get("Retry-After")).toBe("2");
    expect(res.headers.get("x-trace-id")).toBe("trace-hydrate-001");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example");
    expect(kickMock).toHaveBeenCalledTimes(1);
    expect(rateLimit).not.toHaveBeenCalled();
  });

  it("uses failed-backoff retryAfterMs for Retry-After", async () => {
    snapMock.mockReturnValue(snap({ state: "failed", retryAfterMs: 5400 }));
    const res = await proxy(req("/api/auth/login", "POST"));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("6");
    expect((await res.json()).retryAfter).toBe(6);
  });

  it("gates rate-limit-exempt business routes too (exemption is not readiness bypass)", async () => {
    for (const [path, method] of [["/api/chat", "POST"], ["/api/auth/me", "GET"]] as const) {
      const res = await proxy(req(path, method));
      expect(res.status).toBe(503);
    }
  });

  it("always lets exact health probes through without hydration or rate limit", async () => {
    for (const path of ["/api/health", "/api/health/ready", "/api/health/db"]) {
      const res = await proxy(req(path));
      expect(res.status).not.toBe(503);
    }
    expect(snapMock).not.toHaveBeenCalled();
    expect(kickMock).not.toHaveBeenCalled();
    expect(rateLimit).not.toHaveBeenCalled();

    // Prefix near-miss is NOT a health probe (exact match rule preserved).
    const nearMiss = await proxy(req("/api/health/ready/extra"));
    expect(nearMiss.status).toBe(503);
  });

  it("passes traffic when DB hydration ready or in demo mode", async () => {
    snapMock.mockReturnValue(snap({ state: "ready", ready: true }));
    const res1 = await proxy(req("/api/knowledge-base"));
    expect(res1.status).toBe(200);
    expect(rateLimit).toHaveBeenCalledTimes(1);

    snapMock.mockReturnValue(snap({ state: "idle", required: false, ready: true }));
    const res2 = await proxy(req("/api/auth/me"));
    expect(res2.status).toBe(200);
    expect(kickMock).not.toHaveBeenCalled();
  });
});
