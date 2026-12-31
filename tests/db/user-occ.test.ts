// P0-5 真库验收：User.version OCC（updateMany 条件更新）、唯一约束 P2002、
// touchUserLastLogin 不覆盖并发列/版本。需要 DATABASE_URL（隔离测试库）。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { createPgAdapter } from "@/lib/db/adapter";
import { persistUser, touchUserLastLogin, UserVersionConflictError } from "@/lib/db/persist";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;

const prisma = new PrismaClient({ adapter: createPgAdapter(DB_URL ?? "") });
const PREFIX = `occ_${Date.now().toString(36)}`;

suite("User OCC persistence (real Postgres)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
    await prisma.$disconnect();
  });

  it("create 写入 version=1，OCC 更新递增版本，过期 expectedVersion 失败且不改行", async () => {
    const id = `${PREFIX}_u1`;
    const input = {
      id,
      email: `${id}@example.test`,
      name: "初始",
      passwordHash: "pbkdf2$x",
      role: "editor",
      status: "active",
      createdAt: Date.now(),
      lastLoginAt: null,
    };
    await persistUser(input, { create: true });
    let row = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row.version).toBe(1);

    await persistUser({ ...input, name: "改名成功" }, { expectedVersion: 1 });
    row = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row.name).toBe("改名成功");
    expect(row.version).toBe(2);

    await expect(persistUser({ ...input, name: "过期版本写" }, { expectedVersion: 1 })).rejects.toBeInstanceOf(
      UserVersionConflictError
    );
    row = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row.name).toBe("改名成功");
    expect(row.version).toBe(2);
  });

  it("并发两个相同 expectedVersion 的 OCC 更新只有一个成功", async () => {
    const id = `${PREFIX}_race`;
    await persistUser(
      {
        id,
        email: `${id}@example.test`,
        name: "race",
        passwordHash: null,
        role: "viewer",
        status: "active",
        createdAt: Date.now(),
        lastLoginAt: null,
      },
      { create: true }
    );
    const settled = await Promise.allSettled([
      persistUser(
        { id, email: `${id}@example.test`, name: "A", passwordHash: null, role: "admin", status: "active", createdAt: Date.now(), lastLoginAt: null },
        { expectedVersion: 1 }
      ),
      persistUser(
        { id, email: `${id}@example.test`, name: "B", passwordHash: null, role: "viewer", status: "banned", createdAt: Date.now(), lastLoginAt: null },
        { expectedVersion: 1 }
      ),
    ]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(UserVersionConflictError);

    const row = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row.version).toBe(2);
  });

  it("唯一约束并发建号只有一个成功（P2002），touchUserLastLogin 不动角色/版本", async () => {
    const email = `${PREFIX}_unique@example.test`;
    const mk = (id: string) => ({
      id,
      email,
      name: "u",
      passwordHash: null,
      role: "editor",
      status: "active",
      createdAt: Date.now(),
      lastLoginAt: null,
    });
    const results = await Promise.allSettled([
      persistUser(mk(`${PREFIX}_dup1`), { create: true }),
      persistUser(mk(`${PREFIX}_dup2`), { create: true }),
    ]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as { code?: string }).code).toBe("P2002");

    const winner = await prisma.user.findUniqueOrThrow({ where: { email } });
    const ts = Date.now() + 10_000;
    await touchUserLastLogin(winner.id, ts);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: winner.id } });
    expect(after.lastLoginAt?.getTime()).toBe(ts);
    expect(after.role).toBe(winner.role);
    expect(after.version).toBe(winner.version);
  });
});
