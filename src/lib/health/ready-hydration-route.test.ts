import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUser } from "@/lib/auth/guard";

vi.mock("@/lib/db/hydrate", () => ({
  getHydrationSnapshot: vi.fn(),
  startBackgroundHydration: vi.fn(),
}));
vi.mock("@/lib/health/readiness", () => ({
  checkReadiness: vi.fn(async () => []),
  alertOnReadiness: vi.fn(),
  readinessState: vi.fn(() => ({ degradedSince: null })),
}));
const { guardState } = vi.hoisted(() => ({ guardState: { user: null as RequestUser | null } }));
vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: async () => guardState.user,
}));
vi.mock("@/lib/queue", () => ({
  queueBackpressureSnapshot: vi.fn(async () => ({ backpressured: false })),
}));
vi.mock("@/lib/rate-limit", () => ({
  rateLimitDegradation: vi.fn(() => ({ degraded: false })),
}));
vi.mock("@/lib/auth/jti-shared", () => ({
  jtiStoreDegradation: vi.fn(() => ({ degraded: false })),
}));
vi.mock("@/lib/db/retry", () => ({
  dbRetrySnapshot: vi.fn(() => ({})),
}));

import { GET } from "@/app/api/health/ready/route";
import { getHydrationSnapshot, startBackgroundHydration } from "@/lib/db/hydrate";

function snap(overrides: Partial<ReturnType<typeof getHydrationSnapshot>> = {}) {
  return {
    state: "running" as const,
    ready: false,
    required: true,
    attempt: 1,
    startedAt: 1000,
    finishedAt: null,
    durationMs: null,
    retryAfterMs: 0,
    lastError: "connect ECONNREFUSED secret-db.internal:5432",
    counts: { users: 10 },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  guardState.user = null;
  vi.mocked(getHydrationSnapshot).mockReturnValue(snap());
});

describe("GET /api/health/ready hydration gate", () => {
  it("returns 503 status=degraded while hydration running and nudges prewarm", async () => {
    const res = await GET(new Request("http://localhost/api/health/ready"));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    const body = await res.json();
    expect(body.status).toBe("degraded");
    expect(body.degraded).toContain("hydration");
    expect(body.hydration).toMatchObject({ state: "running", ready: false, required: true, attempt: 1 });
    expect(startBackgroundHydration).toHaveBeenCalled();
  });

  it("hides hydration lastError from anonymous callers even with ?verbose=1", async () => {
    vi.mocked(getHydrationSnapshot).mockReturnValue(snap({ state: "failed", retryAfterMs: 4000 }));
    const res = await GET(new Request("http://localhost/api/health/ready?verbose=1"));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.hydration.lastError).toBeUndefined();
    expect(res.headers.get("Retry-After")).toBe("4");
  });

  it("exposes lastError to admin/owner verbose callers only", async () => {
    guardState.user = {
      id: "u_admin", email: "a@x.test", name: "A", role: "admin", platformRole: "admin", workspaceId: "ws1",
    } as RequestUser;
    vi.mocked(getHydrationSnapshot).mockReturnValue(snap({ state: "failed" }));
    const res = await GET(new Request("http://localhost/api/health/ready?verbose=1"));
    const body = await res.json();
    expect(body.hydration.lastError).toContain("secret-db.internal");

    // Admin without verbose=1 still gets no detail error string.
    const res2 = await GET(new Request("http://localhost/api/health/ready"));
    expect((await res2.json()).hydration.lastError).toBeUndefined();
  });

  it("returns 200 status=ok and hydration summary once ready (or in demo mode)", async () => {
    vi.mocked(getHydrationSnapshot).mockReturnValue(snap({ state: "ready", ready: true, lastError: null, durationMs: 123 }));
    const res = await GET(new Request("http://localhost/api/health/ready"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.degraded).toEqual([]);
    expect(body.hydration).toMatchObject({ state: "ready", ready: true, durationMs: 123 });
    expect(startBackgroundHydration).not.toHaveBeenCalled();

    vi.mocked(getHydrationSnapshot).mockReturnValue(snap({ state: "idle", required: false, ready: true }));
    const demoRes = await GET(new Request("http://localhost/api/health/ready"));
    expect(demoRes.status).toBe(200);
  });
});
