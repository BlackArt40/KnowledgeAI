// Unit tests: provider status aggregation (admin panel data source).
import { describe, expect, it } from "vitest";
import { getProviderStatus } from "./status";

describe("getProviderStatus", () => {
  it("reports every provider including external with demo-mode detail", async () => {
    const statuses = await getProviderStatus();
    expect(statuses.map((s) => s.id)).toEqual(
      expect.arrayContaining(["llm", "embedding", "database", "storage", "payment", "ratelimit", "logging", "external"])
    );
    const ext = statuses.find((s) => s.id === "external");
    expect(ext).toBeDefined();
    expect(ext?.enabled).toBe(true); // ArXiv is always available
    expect(ext?.detail).toContain("ArXiv");
  });
});
