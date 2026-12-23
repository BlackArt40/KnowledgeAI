import { describe, expect, it } from "vitest";
import { withRoute } from "./route";
import { getTrace } from "@/lib/observability/trace";

describe("withRoute", () => {
  it("wraps the handler in an api trace and records the response status", async () => {
    const GET = withRoute("GET /api/demo", async () => new Response("ok", { status: 201 }));
    const req = new Request("http://localhost/api/demo?x=1", {
      method: "GET",
      headers: { "x-trace-id": "trace-route-ok-1" },
    });
    const res = await GET(req, {});
    expect(res.status).toBe(201);

    const trace = getTrace("trace-route-ok-1");
    expect(trace?.status).toBe("ok");
    expect(trace?.spans[0].kind).toBe("api");
    expect(trace?.spans[0].attrs).toMatchObject({ method: "GET", path: "/api/demo" });
  });

  it("records thrown errors as 500 and rethrows", async () => {
    const GET = withRoute("GET /api/boom", () => {
      throw new Error("boom");
    });
    const req = new Request("http://localhost/api/boom", {
      method: "GET",
      headers: { "x-trace-id": "trace-route-err-1" },
    });
    await expect(GET(req, {})).rejects.toThrow("boom");

    const trace = getTrace("trace-route-err-1");
    expect(trace?.status).toBe("error");
    expect(trace?.error).toBe("boom");
  });

  it("supports synchronous handlers", async () => {
    const GET = withRoute("GET /api/sync", () => new Response(null, { status: 204 }));
    const req = new Request("http://localhost/api/sync", {
      headers: { "x-trace-id": "trace-route-sync-1" },
    });
    const res = await GET(req, {});
    expect(res.status).toBe(204);
    expect(getTrace("trace-route-sync-1")?.status).toBe("ok");
  });
});
