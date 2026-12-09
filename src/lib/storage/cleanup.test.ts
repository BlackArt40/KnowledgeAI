// cleanup.ts 的单元测试：孤儿分片目录 / 孤儿 KB 目录 / 过期文件 / 定时器。
//
// 模块在加载时就把 `process.cwd()/.uploads` 算成常量，所以每个用例先把 cwd 指到
// 临时目录，再 resetModules + 动态 import，夹具互不干扰。
//
// 动态 import 的 `@/lib/kb/store` 用 mock 顶掉：cleanupOldFiles 用它判断「文件是否
// 还被未解析完的文档需要」，真引 store 会把 prisma/队列整条图拖进来。
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MiniDoc = { content?: string; status?: string };
const docs = vi.hoisted(() => new Map<string, MiniDoc>());
vi.mock("@/lib/kb/store", () => ({ getDocument: (id: string) => docs.get(id) }));

const DAY = 24 * 60 * 60 * 1000;
const TTL_DAYS = 8; // FILE_TTL_MS = 7 天，取 8 天保证超出

let root: string;
let cleanup: typeof import("./cleanup");

const uploads = () => path.join(root, ".uploads");
const chunks = () => path.join(uploads(), ".chunks");

/** 写一个文件；`ageDays > 0` 时把 mtime 拨到过去（TTL 判定看 mtime）。 */
async function writeFile(p: string, data: string, ageDays = 0): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
  if (ageDays > 0) {
    const t = new Date(Date.now() - ageDays * DAY);
    await fs.utimes(p, t, t);
  }
}

/** 把目录的 mtime 拨到过去（chunk 目录的 TTL 判定看目录 mtime）。 */
async function ageDir(p: string, ageDays: number): Promise<void> {
  const t = new Date(Date.now() - ageDays * DAY);
  await fs.utimes(p, t, t);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  docs.clear();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "kai-cleanup-"));
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.resetModules();
  cleanup = await import("./cleanup");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe("runCleanup", () => {
  it("清掉过期孤儿分片目录与孤儿 KB 目录，保留活跃目录与未过期目录", async () => {
    await fs.mkdir(path.join(chunks(), "up_active"), { recursive: true });
    await ageDir(path.join(chunks(), "up_active"), TTL_DAYS);
    await fs.mkdir(path.join(chunks(), "up_orphan"), { recursive: true });
    await fs.writeFile(path.join(chunks(), "up_orphan", "0"), "chunk-bytes");
    await ageDir(path.join(chunks(), "up_orphan"), TTL_DAYS);
    await fs.mkdir(path.join(chunks(), "up_fresh"), { recursive: true });

    await writeFile(path.join(uploads(), "kb_live", "fresh.txt"), "keep");
    await writeFile(path.join(uploads(), "kb_gone", "doc.txt"), "gone");

    const stats = await cleanup.runCleanup(new Set(["kb_live"]), new Set(["up_active"]));

    expect(stats.orphanedChunkDirs).toBe(1);
    expect(stats.orphanedKbDirs).toBe(1);
    expect(stats.errors).toBe(0);
    expect(stats.freedBytes).toBeGreaterThan(0);

    expect(await exists(path.join(chunks(), "up_active"))).toBe(true);
    expect(await exists(path.join(chunks(), "up_orphan"))).toBe(false);
    // 未过期的孤儿目录不清（给崩溃中的上传留恢复窗口）
    expect(await exists(path.join(chunks(), "up_fresh"))).toBe(true);
    expect(await exists(path.join(uploads(), "kb_gone"))).toBe(false);
    expect(await exists(path.join(uploads(), "kb_live", "fresh.txt"))).toBe(true);
  });

  it("没有任何 .uploads 时返回全零而不是抛错", async () => {
    const stats = await cleanup.runCleanup();
    expect(stats).toEqual({
      orphanedChunkDirs: 0,
      orphanedKbDirs: 0,
      oldFiles: 0,
      freedBytes: 0,
      errors: 0,
    });
  });
});

describe("cleanupOrphanedChunks", () => {
  it("不传活跃集合时按「过期即清」处理", async () => {
    await fs.mkdir(path.join(chunks(), "up_old"), { recursive: true });
    await ageDir(path.join(chunks(), "up_old"), TTL_DAYS);

    const stats = await cleanup.cleanupOrphanedChunks();

    expect(stats.orphanedChunkDirs).toBe(1);
    expect(await exists(path.join(chunks(), "up_old"))).toBe(false);
  });

  it("忽略 .chunks 下的普通文件", async () => {
    await fs.mkdir(chunks(), { recursive: true });
    const stray = path.join(chunks(), "stray.txt");
    await writeFile(stray, "not a dir", TTL_DAYS);

    const stats = await cleanup.cleanupOrphanedChunks(new Set<string>());

    expect(stats.orphanedChunkDirs).toBe(0);
    expect(stats.errors).toBe(0);
    expect(await exists(stray)).toBe(true);
  });
});

describe("cleanupOrphanedKbDirs", () => {
  it("跳过 .chunks，只清不在活跃集合里的 KB 目录", async () => {
    await writeFile(path.join(uploads(), "kb_live", "a.txt"), "a");
    await writeFile(path.join(uploads(), "kb_dead", "b.txt"), "bb");
    await fs.mkdir(chunks(), { recursive: true });

    const stats = await cleanup.cleanupOrphanedKbDirs(new Set(["kb_live"]));

    expect(stats.orphanedKbDirs).toBe(1);
    expect(stats.freedBytes).toBe(2);
    expect(await exists(path.join(uploads(), "kb_live"))).toBe(true);
    expect(await exists(path.join(uploads(), "kb_dead"))).toBe(false);
    expect(await exists(chunks())).toBe(true);
  });
});

describe("runCleanup 内的过期文件清理", () => {
  it("删掉超过 TTL 的文件，保留未过期文件", async () => {
    await writeFile(path.join(uploads(), "kb_live", "old.txt"), "12345", TTL_DAYS);
    await writeFile(path.join(uploads(), "kb_live", "fresh.txt"), "fresh");

    const stats = await cleanup.runCleanup(new Set(["kb_live"]));

    expect(stats.oldFiles).toBe(1);
    expect(stats.freedBytes).toBe(5);
    expect(await exists(path.join(uploads(), "kb_live", "old.txt"))).toBe(false);
    expect(await exists(path.join(uploads(), "kb_live", "fresh.txt"))).toBe(true);
  });

  it("还等着被解析的文档文件即使过期也不删（L-4）", async () => {
    await writeFile(path.join(uploads(), "kb_live", "doc_abc123-report.pdf"), "pdf", TTL_DAYS);
    docs.set("doc_abc123", { status: "parsing" });

    const stats = await cleanup.runCleanup(new Set(["kb_live"]));

    expect(stats.oldFiles).toBe(0);
    expect(await exists(path.join(uploads(), "kb_live", "doc_abc123-report.pdf"))).toBe(true);
  });

  it("已解析完（ready）或已失败的文档，文件照常过期清理", async () => {
    await writeFile(path.join(uploads(), "kb_live", "doc_abc123-ready.pdf"), "pdf", TTL_DAYS);
    await writeFile(path.join(uploads(), "kb_live", "doc_def456-failed.pdf"), "pdf", TTL_DAYS);
    docs.set("doc_abc123", { status: "ready", content: "已抽取正文" });
    docs.set("doc_def456", { status: "failed" });

    const stats = await cleanup.runCleanup(new Set(["kb_live"]));

    expect(stats.oldFiles).toBe(2);
    expect(await exists(path.join(uploads(), "kb_live", "doc_abc123-ready.pdf"))).toBe(false);
    expect(await exists(path.join(uploads(), "kb_live", "doc_def456-failed.pdf"))).toBe(false);
  });

  it("文档已有正文时不再保护文件", async () => {
    await writeFile(path.join(uploads(), "kb_live", "doc_aaa111-x.md"), "md", TTL_DAYS);
    docs.set("doc_aaa111", { status: "vectorizing", content: "正文已就位" });

    const stats = await cleanup.runCleanup(new Set(["kb_live"]));

    expect(stats.oldFiles).toBe(1);
  });

  it("文件名不是 <docId>- 形式时按 mtime 直接清理", async () => {
    await writeFile(path.join(uploads(), "kb_live", "notes.md"), "md", TTL_DAYS);
    docs.set("doc_aaa111", { status: "parsing" });

    const stats = await cleanup.runCleanup(new Set(["kb_live"]));

    expect(stats.oldFiles).toBe(1);
    expect(await exists(path.join(uploads(), "kb_live", "notes.md"))).toBe(false);
  });
});

describe("startCleanupTimer", () => {
  it("注册一个 1 小时间隔的定时器，重复调用不叠加，回调里真的跑清理", async () => {
    await writeFile(path.join(uploads(), "kb_live", "old.txt"), "1234", TTL_DAYS);
    const spy = vi.spyOn(globalThis, "setInterval");

    cleanup.startCleanupTimer();
    cleanup.startCleanupTimer(); // 幂等：不应注册第二个 interval

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toBe(60 * 60 * 1000);

    // 手动触发一次回调（等价于「过了一个小时」），避免依赖真实等待。
    await (spy.mock.calls[0]?.[0] as () => Promise<void>)();

    expect(await exists(path.join(uploads(), "kb_live", "old.txt"))).toBe(false);
  });
});
