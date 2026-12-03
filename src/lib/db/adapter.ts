// Prisma 7 移除了 Rust 查询引擎：所有数据库都必须通过 driver adapter 连接。
// 这里统一封装 PostgreSQL adapter，避免 6 个构造点各自拼参数。
import type { PoolConfig } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * 用连接串创建 PostgreSQL driver adapter。
 *
 * Prisma 6 的连接串支持 `?schema=xxx`，但 Prisma 7 换成 node-postgres 后该
 * 参数不会被驱动识别（pg 只把它当未知选项忽略），必须显式交给 adapter：
 * - 第二个参数 `{ schema }` 让生成的查询带上 schema 前缀；
 * - 连接级 `options=-c search_path=...` 让 `$queryRaw` 这类原始 SQL
 *   （迁移核对 / 运维脚本）也解析到同一 schema。
 * 两者缺一都会让查询落回 `public` —— CI 的 replay/test 库正是靠
 * `?schema=replay` 与主库隔离的。
 */
export function createPgAdapter(rawUrl: string): PrismaPg {
  let connectionString = rawUrl;
  let schema: string | undefined;
  try {
    const url = new URL(rawUrl);
    schema = url.searchParams.get("schema") ?? undefined;
    url.searchParams.delete("schema");
    connectionString = url.toString();
  } catch {
    // 非标准 URL（unix socket 等）：原样交给 pg。
  }

  const safeSchema = schema && /^[A-Za-z_][A-Za-z0-9_]*$/.test(schema) ? schema : undefined;
  const poolConfig: PoolConfig = {
    connectionString,
    // Prisma 7 改用 node-postgres：默认不再忽略无效 SSL 证书，集群自签证书
    // 场景可用 PGSSLMODE / NODE_EXTRA_CA_CERTS 配置，这里保持驱动默认值。
    ...(safeSchema ? { options: `-c search_path=${safeSchema}` } : {}),
  };
  return new PrismaPg(poolConfig, safeSchema ? { schema: safeSchema } : undefined);
}
