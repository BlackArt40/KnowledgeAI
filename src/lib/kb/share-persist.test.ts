// 第 2 批·数据正确性：KB / 文档公开分享链接的重启语义。
//
// 此前链接只挂在 globalThis 的 Map 里，进程重启后全部 404。这里用内存假库走
// 「创建 → 写穿 → 重启（清空 Map）→ 水合 → 校验」的往返：token、密码哈希、
// 过期时间、次数预算都必须还在，撤销必须落到 DB。
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

/** 两个假表：upsert/findMany/delete/deleteMany 的最小可观测实现。 */
const fake = vi.hoisted(() => {
  const kbShares = new Map<string, Record<string, unknown>>();
  const docShares = new Map<string, Record<string, unknown>>();

  const table = (rows: Map<string, Record<string, unknown>>, ownerKey: "kbId" | "docId") => ({
    findMany: vi.fn(async () => [...rows.values()]),
    upsert: vi.fn(
      async (opts: { where: { token: string }; update: Row; create: Row }) => {
        const current = rows.get(opts.where.token);
        rows.set(opts.where.token, current ? { ...current, ...opts.update } : opts.create);
        return undefined;
      }
    ),
    delete: vi.fn(async (opts: { where: { token: string } }) => {
      rows.delete(opts.where.token);
      return undefined;
    }),
    deleteMany: vi.fn(
      async (opts: { where: { kbId?: string; docId?: string; token?: { not?: string } } }) => {
        const where = opts.where ?? {};
        for (const [token, row] of [...rows]) {
          if (where[ownerKey] !== undefined && row[ownerKey] !== where[ownerKey]) continue;
          if (where.token?.not !== undefined && token === where.token.not) continue;
          rows.delete(token);
        }
        return { count: 0 };
      }
    ),
  });

  return {
    kbShares,
    docShares,
    db: {
      // 本用例只关心分享链接两张表；KB / 文档的写穿调用保持静默（fire-and-forget）。
      knowledgeBase: { upsert: vi.fn(async () => undefined), findUnique: vi.fn(async () => null) },
      kbDocument: { upsert: vi.fn(async () => undefined), findUnique: vi.fn(async () => null) },
      kbShare: table(kbShares, "kbId"),
      docShare: table(docShares, "docId"),
    },
  };
});

vi.mock("@/lib/db/prisma", () => ({
  getDb: vi.fn(async () => fake.db),
  isDbEnabled: vi.fn(() => true),
}));

import { hydrateDocShares, hydrateKbShares } from "@/lib/db/hydrate/shares";
import { addDocument, createKb } from "./store";
import { checkKbShare, createKbShare, getKbShare, revokeKbShareByKb } from "./kb-share";
import { checkDocShare, createDocShare, getDocShareByDoc, revokeDocShareByDoc } from "./doc-share";

const OWNER = "usr_owner";

/** 模拟重启：只清内存 Map，DB 行（假库里的 Map）保留。 */
function restartSharing(): void {
  delete (globalThis as Record<string, unknown>).__KAI_KB_SHARE_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_DOC_SHARE_STORE__;
}

function newKb(name = "分享库"): string {
  return createKb({ name, desc: "" }, OWNER).id;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_KB_SHARE_STORE__;
  delete (globalThis as Record<string, unknown>).__KAI_DOC_SHARE_STORE__;
  fake.kbShares.clear();
  fake.docShares.clear();
  vi.clearAllMocks();
});

describe("KB 分享链接落库", () => {
  it("创建 → 重启 → 水合：token/密码/过期/次数都还在", async () => {
    const kbId = newKb();
    const expiresAt = Date.now() + 60 * 60 * 1000;
    const share = createKbShare({
      kbId,
      createdBy: OWNER,
      expiresAt,
      password: "s3cret",
      maxViews: 3,
    });

    await vi.waitFor(() => expect(fake.db.kbShare.upsert).toHaveBeenCalled());
    const row = fake.kbShares.get(share.token)!;
    expect(row).toMatchObject({ kbId, createdBy: OWNER, maxViews: 3, views: 0 });
    expect(row.expiresAt).toBeInstanceOf(Date);
    // 密码只落哈希，不落明文
    expect(typeof row.passwordHash).toBe("string");
    expect(String(row.passwordHash)).not.toContain("s3cret");

    restartSharing();
    await hydrateKbShares();

    const back = getKbShare(share.token)!;
    expect(back).toMatchObject({ kbId, createdBy: OWNER, expiresAt, maxViews: 3, views: 0 });
    // 重启后密码仍然可校验（哈希本身也恢复了）
    expect(checkKbShare(share.token, "s3cret").ok).toBe(true);
    expect(checkKbShare(share.token, "wrong")).toMatchObject({ status: 401 });
  });

  it("访问计数写穿，重启后不会被刷新成 0", async () => {
    const kbId = newKb();
    const share = createKbShare({ kbId, createdBy: OWNER });

    expect(checkKbShare(share.token).ok).toBe(true);
    await vi.waitFor(() => expect(fake.kbShares.get(share.token)?.views).toBe(1));

    restartSharing();
    await hydrateKbShares();
    expect(getKbShare(share.token)?.views).toBe(1);
  });

  it("撤销链接会删除 DB 行（重启后不会复活）", async () => {
    const kbId = newKb();
    const share = createKbShare({ kbId, createdBy: OWNER });
    await vi.waitFor(() => expect(fake.kbShares.has(share.token)).toBe(true));

    expect(revokeKbShareByKb(kbId)).toBe(true);
    await vi.waitFor(() =>
      expect(fake.db.kbShare.delete).toHaveBeenCalledWith({ where: { token: share.token } })
    );
    expect(fake.kbShares.size).toBe(0);

    restartSharing();
    await hydrateKbShares();
    expect(getKbShare(share.token)).toBeUndefined();
  });
});

describe("文档分享链接落库", () => {
  it("创建 → 重启 → 水合：链接仍能打开且密码有效", async () => {
    const kbId = newKb("文档分享库");
    const doc = addDocument({
      kbId,
      name: "note.md",
      size: 10,
      content: "# 正文",
      skipEnqueue: true,
    });
    const share = createDocShare({ docId: doc.id, createdBy: OWNER, password: "doc-pass" });

    await vi.waitFor(() => expect(fake.db.docShare.upsert).toHaveBeenCalled());
    expect(fake.docShares.get(share.token)).toMatchObject({ docId: doc.id, views: 0 });

    restartSharing();
    await hydrateDocShares();

    expect(getDocShareByDoc(doc.id)?.token).toBe(share.token);
    expect(checkDocShare(share.token, "doc-pass")).toMatchObject({ ok: true });
    expect(checkDocShare(share.token, "nope")).toMatchObject({ status: 401 });
  });

  it("撤销文档链接会删除 DB 行", async () => {
    const kbId = newKb("撤销库");
    const doc = addDocument({ kbId, name: "a.md", size: 1, skipEnqueue: true });
    const share = createDocShare({ docId: doc.id, createdBy: OWNER });
    await vi.waitFor(() => expect(fake.docShares.has(share.token)).toBe(true));

    expect(revokeDocShareByDoc(doc.id)).toBe(true);
    await vi.waitFor(() =>
      expect(fake.db.docShare.delete).toHaveBeenCalledWith({ where: { token: share.token } })
    );
    expect(fake.docShares.size).toBe(0);
  });
});
