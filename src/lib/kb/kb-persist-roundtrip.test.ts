// 第 2 批·数据正确性：KnowledgeBase 的字段往返契约。
//
// 背景：color / initial 只停留在内存（createKb 接收但不落库），水合时被硬编码
// 回默认值；settings.graphRag 水合只回填 4 个键；OCC version 没有列，重启后归 1
// 让客户端带着旧 baseVersion 的 PATCH 持续 409。
//
// 这里模拟「写入 → 重启（只保留 DB 行）→ 水合」，断言字段完全等价。
import { beforeEach, describe, expect, it, vi } from "vitest";

interface UpsertOptions {
  where: { id: string };
  update: Record<string, unknown>;
  create: Record<string, unknown>;
}

const upsertMock = vi.hoisted(() =>
  vi.fn(async (_opts: UpsertOptions) => undefined)
);

vi.mock("@/lib/db/prisma", () => ({
  getDb: vi.fn(async () => ({ knowledgeBase: { upsert: upsertMock } })),
  isDbEnabled: vi.fn(() => true),
}));

import { persistKb } from "@/lib/db/persist";
import { hydrateKb } from "@/lib/db/hydrate/identity";
import type { PrismaKb } from "@/lib/db/types";
import { createKb, getKb, updateKbSettings } from "./store";

/** 清空内存 store（模拟进程重启），并阻止 seed() 重新灌演示数据。 */
function restartMemory(): void {
  (globalThis as Record<string, unknown>).__KAI_KB_STORE__ = {
    kbs: new Map(),
    docs: new Map(),
    seeded: true,
  };
}

/** 把 persistKb 写出的 create 载荷还原成一条 DB 行（= 重启后 findMany 的行）。 */
function persistedRow(): PrismaKb {
  const call = upsertMock.mock.calls.at(-1)?.[0] as
    | { create: Record<string, unknown> }
    | undefined;
  if (!call) throw new Error("persistKb 没有写入任何行");
  const c = call.create;
  return {
    id: c.id as string,
    name: c.name as string,
    description: (c.description ?? null) as string | null,
    color: c.color as string,
    initial: c.initial as string,
    ownerId: c.ownerId as string,
    teamId: null,
    workspaceId: c.workspaceId as string,
    version: c.version as number,
    settings: c.settings,
    createdAt: c.createdAt as Date,
    updatedAt: c.updatedAt as Date,
  };
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
  upsertMock.mockClear();
});

describe("KB persist → hydrate 字段等价", () => {
  it("createKb 的 name/desc/color/initial/settings/version 全部往返", async () => {
    const kb = createKb(
      { name: "产品知识库", desc: "产品需求与发布说明", color: "#6366f1", initial: "产" },
      "usr_owner",
      "ws_demo"
    );
    await persistKb(kb);

    const row = persistedRow();
    // 写穿载荷必须真的带上了此前丢失的字段
    expect(row.color).toBe("#6366f1");
    expect(row.initial).toBe("产");
    expect(row.description).toBe("产品需求与发布说明");
    expect(row.version).toBe(1);

    restartMemory();
    hydrateKb(row);

    // 全字段等价（含 color/initial/desc/settings/version/workspaceId/时间戳）
    expect(getKb(kb.id)).toEqual(kb);
  });

  it("settings（含 graphRag）与 OCC version 跨重启保持，旧 baseVersion 不再 409", async () => {
    const kb = createKb({ name: "设置库", desc: "" }, "usr_owner");
    const updated = updateKbSettings(kb.id, { topK: 9, graphRag: false });
    expect(updated?.conflict).toBe(false);
    expect(updated?.kb.version).toBe(2);
    await persistKb(updated!.kb);

    const row = persistedRow();
    expect(row.version).toBe(2);
    expect(row.settings).toMatchObject({ topK: 9, graphRag: false });

    restartMemory();
    hydrateKb(row);

    const back = getKb(kb.id)!;
    expect(back.version).toBe(2);
    expect(back.settings.topK).toBe(9);
    // 第 5 个键此前漏水合，重启后开关会静默回到默认
    expect(back.settings.graphRag).toBe(false);

    // 重启前客户端看到的版本是 2：带着它 PATCH 必须成功（修复前版本归 1 → 409）
    const next = updateKbSettings(kb.id, { topK: 10 }, { baseVersion: 2 });
    expect(next?.conflict).toBe(false);
    expect(next?.kb.version).toBe(3);
  });

  it("历史行：Tailwind 色值归一为空串，initial 缺失时回退 name 首字", () => {
    const kb = createKb({ name: "数据平台", desc: "" }, "usr_owner");
    const row: PrismaKb = {
      id: kb.id,
      name: "数据平台",
      description: "历史描述",
      color: "from-indigo-500/15", // 旧版本写入的 Tailwind 类片段
      initial: null,
      ownerId: "usr_owner",
      teamId: null,
      workspaceId: "ws_default",
      settings: { chunkSize: 800, chunkOverlap: 80, embeddingModel: "bge-m3", topK: 8 },
      createdAt: new Date(1_700_000_000_000),
      updatedAt: new Date(1_700_000_001_000),
    };

    restartMemory();
    hydrateKb(row);

    const back = getKb(kb.id)!;
    expect(back.color).toBe(""); // 前端 kb-color.ts 回退哈希调色板
    expect(back.initial).toBe("数");
    expect(back.desc).toBe("历史描述");
    expect(back.version).toBe(1); // 缺列时的默认 baseVersion
    expect(back.settings).toEqual({
      chunkSize: 800,
      chunkOverlap: 80,
      embeddingModel: "bge-m3",
      topK: 8,
    });
  });
});
