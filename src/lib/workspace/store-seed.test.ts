import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyWorkspaceStore } from "@/lib/db/store-factories";
import { listAllWorkspaces, resolveWorkspace, getWorkspace } from "./store";

afterEach(() => {
  vi.unstubAllEnvs();
  const g = globalThis as Record<string, unknown>;
  delete g.__KAI_WORKSPACE_STORE__;
  delete g.__KAI_WORKSPACE_MEMBER_STORE__;
});

describe("workspace store demo seed vs DB strictness (P1-2)", () => {
  it("seeds demo ws_default in memory when DATABASE_URL is not set", () => {
    vi.stubEnv("DATABASE_URL", "");
    const g = globalThis as Record<string, unknown>;
    delete g.__KAI_WORKSPACE_STORE__;
    delete g.__KAI_WORKSPACE_MEMBER_STORE__;

    expect(listAllWorkspaces().some((w) => w.id === "ws_default")).toBe(true);
    expect(getWorkspace("ws_default")).toBeDefined();
  });

  it("starts genuinely empty when DATABASE_URL is set and does not fall back to demo tenant", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://user:pass@localhost:55439/testdb");
    const g = globalThis as Record<string, unknown>;
    delete g.__KAI_WORKSPACE_STORE__;
    delete g.__KAI_WORKSPACE_MEMBER_STORE__;

    expect(listAllWorkspaces()).toEqual([]);
    expect(resolveWorkspace("usr_owner")).toBeNull();
    // createEmptyWorkspaceStore factory itself is truly empty too.
    expect(createEmptyWorkspaceStore().size).toBe(0);
  });
});
