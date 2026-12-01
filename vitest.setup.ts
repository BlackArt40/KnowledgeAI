// 单元测试必须与部署环境隔离。
//
// 本机 `.env.local` 会被 Vitest 读进 `process.env`，其中的真实配置（OPENAI_API_KEY /
// REDIS_URL / DATABASE_URL / VECTOR_STORE …）会改变代码分支，使同一份代码在本地与
// CI 上覆盖率不一致。2026-12-01 的 unit job 就是因此失败：本地因存在
// OPENAI_API_KEY 多覆盖了 llm/provider.ts 的两条 env 分支，CI 没有该文件，llm 目录
// 覆盖率贴着阈值（functions 80.76% / branches 66.66% vs 81% / 67%）抖动。
//
// 这里把 `.env.example`（仓库内环境变量的唯一事实源）里出现的名字全部从
// `process.env` 删除；需要特定取值的用例自行 `vi.stubEnv()`，结束再
// `vi.unstubAllEnvs()`。新增环境变量只要写进 `.env.example` 就会自动纳入清理。
import { readFileSync } from "node:fs";

const ENV_EXAMPLE = new URL(".env.example", import.meta.url);

const DOCUMENTED_NAMES = Array.from(
  readFileSync(ENV_EXAMPLE, "utf8").matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]{2,})\s*=/gm),
  (match) => match[1]
);

for (const name of new Set(DOCUMENTED_NAMES)) delete process.env[name];
