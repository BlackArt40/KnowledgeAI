// Security scan regression: /api/models/test validated baseUrl with
// resolveSafeModelBaseUrl but then fetched the raw string with the default
// redirect:"follow", and echoed upstream error bodies/errors to the caller.
// A public host could 302 to the cloud metadata service and leak its response.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lookup = vi.fn();
vi.mock("node:dns/promises", () => ({
  default: { lookup: (...args: unknown[]) => lookup(...args) },
}));

vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: vi.fn(async () => ({
    id: "usr_1",
    email: "user@example.dev",
    name: "User",
    role: "editor",
    workspaceId: "ws_default",
  })),
}));

import { POST } from "@/app/api/models/test/route";

const fetchMock = vi.fn();

function request(body: unknown): Request {
  return new Request("http://localhost/api/models/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockResolvedValue([{ address: "93.184.216.34" }]);
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.LLM_ALLOW_PRIVATE_BASE_URL;
  delete process.env.SSRF_ALLOW_PRIVATE_HOSTS;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/models/test SSRF", () => {
  it("rejects a redirect to the cloud metadata service without following it", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      })
    );

    const res = await POST(request({
      baseUrl: "https://public.example.com/v1",
      chatModel: "gpt-4o-mini",
    }));
    const data = (await res.json()) as { error?: string };

    expect(res.status).toBe(400);
    expect(data.error).toContain("云元数据");
    // The blocked hop must never be requested.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
  });

  it("never echoes the upstream error body", async () => {
    fetchMock.mockResolvedValue(new Response("secret internal response", { status: 401 }));

    const res = await POST(request({
      baseUrl: "https://public.example.com/v1",
      chatModel: "gpt-4o-mini",
    }));
    const data = (await res.json()) as { error?: string };

    expect(data.error).toBe("HTTP 401");
    expect(JSON.stringify(data)).not.toContain("secret internal");
  });

  it("does not leak fetch error messages (internal hostnames/DNS details)", async () => {
    fetchMock.mockRejectedValue(new Error("getaddrinfo ENOTFOUND internal.secret.local"));

    const res = await POST(request({
      baseUrl: "https://public.example.com/v1",
      chatModel: "gpt-4o-mini",
    }));
    const data = (await res.json()) as { error?: string };

    expect(res.status).toBe(502);
    expect(data.error).toBe("连接失败");
    expect(JSON.stringify(data)).not.toContain("internal.secret.local");
  });
});
