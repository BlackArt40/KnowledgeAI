// Unit tests for deleteWorkspaceFromDb (P0-6): single transaction + conditional
// kb_chunks cleanup via to_regclass so memory vector mode never hits 42P01.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: true,
  dbAvailable: true,
  queryRawUnsafe: vi.fn(),
  executeRawUnsafe: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/db/prisma", () => ({
  isDbEnabled: () => mocks.enabled,
  getDb: async () =>
    mocks.dbAvailable
      ? {
          $queryRawUnsafe: mocks.queryRawUnsafe,
          $executeRawUnsafe: mocks.executeRawUnsafe,
          $transaction: mocks.transaction,
        }
      : null,
}));

import { deleteWorkspaceFromDb } from "./workspace";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.dbAvailable = true;
  mocks.queryRawUnsafe.mockResolvedValue([{ regclass: null }]);
  mocks.executeRawUnsafe.mockResolvedValue(1);
  // Run the callback against a tx client sharing the same raw mocks.
  mocks.transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
    cb({
      $queryRawUnsafe: mocks.queryRawUnsafe,
      $executeRawUnsafe: mocks.executeRawUnsafe,
    })
  );
});

describe("deleteWorkspaceFromDb", () => {
  it("skips kb_chunks DELETE inside one transaction when table is absent (memory mode)", async () => {
    expect(await deleteWorkspaceFromDb("ws_mem_1")).toBe(true);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.queryRawUnsafe).toHaveBeenCalledWith("SELECT to_regclass('kb_chunks')::text AS regclass");

    const execSqls = mocks.executeRawUnsafe.mock.calls.map((c) => String(c[0]));
    expect(execSqls.some((s) => s.includes("kb_chunks"))).toBe(false);
    expect(execSqls).toEqual(['DELETE FROM "Workspace" WHERE id = $1']);
    expect(mocks.executeRawUnsafe.mock.calls[0][1]).toBe("ws_mem_1");
  });

  it("deletes kb_chunks rows for the workspace KBs before Workspace when table exists", async () => {
    mocks.queryRawUnsafe.mockResolvedValue([{ regclass: "kb_chunks" }]);
    expect(await deleteWorkspaceFromDb("ws_vec_1")).toBe(true);

    const execSqls = mocks.executeRawUnsafe.mock.calls.map((c) => String(c[0]));
    expect(execSqls).toHaveLength(2);
    expect(execSqls[0]).toContain("DELETE FROM kb_chunks");
    expect(execSqls[1]).toBe('DELETE FROM "Workspace" WHERE id = $1');
    // Both execute statements went through the transaction callback (tx), and
    // transaction itself ran exactly once.
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("returns false on transaction failure (DB-first contract preserved)", async () => {
    mocks.transaction.mockRejectedValueOnce(new Error("deadlock"));
    expect(await deleteWorkspaceFromDb("ws_fail_1")).toBe(false);
  });

  it("returns true without touching DB when DB is disabled or client unavailable", async () => {
    mocks.enabled = false;
    expect(await deleteWorkspaceFromDb("ws_off")).toBe(true);
    mocks.enabled = true;
    mocks.dbAvailable = false;
    expect(await deleteWorkspaceFromDb("ws_nodb")).toBe(true);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
