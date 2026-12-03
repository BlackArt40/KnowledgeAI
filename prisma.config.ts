// Prisma 7 的 CLI 配置入口（`package.json#prisma` 已被移除）。
//
// - 本地开发把连接串放在 `.env.local`（Next 约定）；CI / 生产直接用环境变量。
// - v7 的 CLI 不再自动加载 .env，所以这里显式 dotenv。
// - migrate 的 shadow 库同样在这里配置，`prisma migrate diff` 不再接受
//   --shadow-database-url。
import { config as loadEnv } from "dotenv";
import { defineConfig } from "prisma/config";

loadEnv({ path: [".env.local", ".env"], quiet: true });

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  // 直接用 process.env 而不是 env()：后者在变量缺失时会让 `prisma validate`
  // / `generate` 也直接抛错，而这两条命令不需要连接数据库。
  // shadowDatabaseUrl 为空串会被 Prisma 判为非法连接串，未配置时干脆不传。
  datasource: {
    url: process.env.DATABASE_URL ?? "",
    ...(process.env.SHADOW_DATABASE_URL
      ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL }
      : {}),
  },
});
