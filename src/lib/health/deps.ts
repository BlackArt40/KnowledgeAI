// ---------------------------------------------------------------------------
// Required external dependencies (批 3：可观测与门禁).
//
// 生产环境必须配置 DATABASE_URL + REDIS_URL。缺任意一个，历史行为是静默降级：
//   - 无 DATABASE_URL -> 内存 store（重启即丢，写穿 DB 的持久化整条失效）
//   - 无 REDIS_URL    -> 进程内队列 / 独立 worker 空转退出（任务无人消费）
//   - /api/health/ready 把两者都当作「合法演示态」skipped，聚合仍 200
// 于是坏配置的容器照常 healthy、照常接流量。这里收敛成单一判据，供
// instrumentation（启动 fail-fast）、worker（自愈退出）、readiness（503）共用。
//
// KAI_ALLOW_MEMORY_STORE=1 是显式逃生阀：只给本地演示、e2e、CI 里的一次性
// `next start` 实例用。它表示「本次启动已声明没有外部依赖」，不是隐式兜底。
// ---------------------------------------------------------------------------

export const REQUIRED_EXTERNAL_DEPS = ["db", "redis"] as const;
export type RequiredDep = (typeof REQUIRED_EXTERNAL_DEPS)[number];

/** 是否显式允许内存模式（本地演示 / e2e / CI 临时实例）。 */
export function memoryFallbackAllowed(): boolean {
  const raw = (process.env.KAI_ALLOW_MEMORY_STORE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** 生产（且未显式声明演示实例）必须连真实 DB + Redis。 */
export function requiresExternalDeps(): boolean {
  return process.env.NODE_ENV === "production" && !memoryFallbackAllowed();
}

/** 未配置的必需依赖名（空数组 = 配齐了）。 */
export function missingRequiredDeps(): RequiredDep[] {
  const missing: RequiredDep[] = [];
  if (!process.env.DATABASE_URL) missing.push("db");
  if (!process.env.REDIS_URL) missing.push("redis");
  return missing;
}
