// ---------------------------------------------------------------------------
// Database Client - lazy Prisma initialization.
//
// The in-memory stores (src/lib/*/store.ts) are used by default for the demo.
// When DATABASE_URL is set, this provides a Prisma client for production
// persistence.
//
// To enable: npx prisma generate && npx prisma migrate deploy (@prisma/client
// is a hard dependency; DATABASE_URL + AUTH_SECRET come from the environment)
// ---------------------------------------------------------------------------

import type { PrismaClient } from "./types";
import { createPgAdapter } from "./adapter";
import { withDbRetry } from "./retry";
import { log } from "@/lib/obs/log";

let _prisma: PrismaClient | null = null;

/**
 * Wrap the Prisma client so every delegate call gets the transient retry
 * layer. Model delegates (`user`, `apiKey`, ...) are plain objects with
 * async methods; the proxy recurses one level and leaves promises/arrays
 * untouched.
 */
function withRetryProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(obj, prop, receiver);
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          withDbRetry(() => (value as (...a: unknown[]) => Promise<unknown>).apply(obj, args));
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return withRetryProxy(value as object);
      }
      return value;
    },
  }) as T;
}

/**
 * Get the Prisma client (lazy singleton).
 * Returns null if DATABASE_URL is not set or the client fails to load.
 */
export async function getDb(): Promise<PrismaClient | null> {
  if (!process.env.DATABASE_URL) return null;
  if (_prisma) return _prisma;
  try {
    const { PrismaClient } = await import("@prisma/client");
    // Prisma 7：Client 必须由 driver adapter 提供连接（不再读 schema 的 url）。
    const adapter = createPgAdapter(process.env.DATABASE_URL);
    _prisma = withRetryProxy(new PrismaClient({ adapter }) as unknown as PrismaClient);
    log.info("[db] Prisma client initialized");
    return _prisma;
  } catch (err) {
    // 批 3：配了 DATABASE_URL 却加载失败时，原来只 warn 一行就退回内存 store
    // （静默降级）。现在按 error 记录；readiness 的 db 检查会因此 degraded（503），
    // compose / blue-green 的健康检查据此拒绝这个实例。
    log.error({ err }, "[db] Prisma client load failed - database unavailable");
    return null;
  }
}

/** Whether a real database is configured. */
export function isDbEnabled(): boolean {
  return !!process.env.DATABASE_URL;
}
