// ---------------------------------------------------------------------------
// Proxy 层路由规则（纯函数，单测见 proxy-rules.test.ts）。
//
// 2026-12-16 审查 P0-1：旧实现用 `pathname.startsWith(p)` 前缀匹配 SKIP_PATHS，
// 导致 /api/notifications、/api/chat、/api/integrations/bot 的整个子树（含
// POST/PATCH 写接口）都绕过了全局限流。这里改成显式规则：
//   - 精确路径：不做子路径匹配；
//   - 目录前缀：以 `/` 结尾，只匹配该目录本身及其后代（边界安全）；
//   - 方法过滤：豁免只对声明的方法生效（例如 /api/notifications 仅 GET 免限流）。
// ---------------------------------------------------------------------------

export interface ExemptRule {
  /** 精确路径；以 `/` 结尾时表示目录前缀（`/api/x/` 匹配 `/api/x/**`，不匹配 `/api/x2`） */
  path: string;
  /** 仅这些 HTTP 方法豁免；缺省 = 所有方法 */
  methods?: readonly string[];
}

/**
 * 免限流清单。只放两类：
 *   1) 路由内部已有独立限流档位：chat（user+kb 档位在 handleChatRequest）、
 *      agent/run（agent 档位在 handleAgentRun）、billing webhook（签名校验）、
 *      integrations/bot/m/<token>（integration 档位在回调路由）、share（token
 *      即凭据，路由内 publicShareRateLimit）；
 *   2) 高频轮询/探针/静态元数据：notifications GET（前端 30s 轮询）、auth/me GET
 *      （每次页面加载）、openapi.json GET。
 * 健康探针（/api/health*）由 isHealthProbePath 在 proxy 更早处短路。
 */
export const RATE_LIMIT_EXEMPT_RULES: readonly ExemptRule[] = [
  { path: "/api/chat", methods: ["POST"] },
  { path: "/api/agent/run", methods: ["POST"] },
  { path: "/api/billing/webhook", methods: ["POST"] },
  { path: "/api/integrations/bot/m/", methods: ["POST"] },
  { path: "/api/share/" },
  { path: "/api/notifications", methods: ["GET"] },
  { path: "/api/auth/me", methods: ["GET"] },
  { path: "/api/openapi.json", methods: ["GET"] },
];

/** 健康探针路径：不得等待 DB 水合、不得被限流（liveness 必须与依赖解耦）。 */
export const HEALTH_PROBE_PATHS: ReadonlySet<string> = new Set([
  "/api/health",
  "/api/health/ready",
  "/api/health/db",
]);

export function isHealthProbePath(pathname: string): boolean {
  return HEALTH_PROBE_PATHS.has(pathname);
}

/**
 * 是否豁免 proxy 全局限流。
 * 规则：`/events` 后缀（所有 SSE 变更流，路由内各自限流）→ 显式规则表。
 */
export function isRateLimitExempt(pathname: string, method: string): boolean {
  if (pathname.endsWith("/events")) return true;
  const upper = method.toUpperCase();
  return RATE_LIMIT_EXEMPT_RULES.some((rule) => {
    if (rule.methods && !rule.methods.includes(upper)) return false;
    if (rule.path.endsWith("/")) return pathname.startsWith(rule.path);
    return pathname === rule.path;
  });
}

const TRACE_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * 解析请求的 trace id：仅当格式合法（8–64 位 [A-Za-z0-9._-]）才复用客户端传入值，
 * 否则回退到生成器（防日志字段注入 / 伪造链路 ID）。空串、超长、含换行/空格一律丢弃。
 */
export function resolveTraceId(raw: string | null, fallback: () => string): string {
  return raw !== null && TRACE_ID_RE.test(raw) ? raw : fallback();
}
