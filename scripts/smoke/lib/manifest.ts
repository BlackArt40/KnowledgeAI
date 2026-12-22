// Inventory of the acceptance smoke scripts, consumed by scripts/smoke/run-all.ts.
//
// Groups describe the runtime prerequisite:
//   lib    - pure library / static scans, no server
//   http   - needs a live dev server at BASE_URL (default http://localhost:3000)
//   limits - needs the server running the DOCUMENTED default rate-limit tiers
//            (anon 20 / kb 60 / user 200 / key 500) - run it in its own step,
//            never alongside a server whose limits were raised for the suite
//   ui     - needs the server + a Chrome/Chromium binary for CDP driving
//   infra  - needs its own extra server/credentials (DB, mock OIDC...).
//            The smoke-infra CI job builds and runs `pnpm start`, then invokes
//            --group infra; scripts that need isolation spawn their own :3100.
export type SmokeGroup = "lib" | "http" | "limits" | "ui" | "infra";

export type SmokePrereq =
  | "chrome"
  | "ocr"
  | "go"
  | "python"
  | "db"
  | "s3";

export interface SmokeEntry {
  id: string;
  group: SmokeGroup;
  /** Overrides `${id}.ts` (e.g. the .tsx renderer test, or the .mjs UI scripts). */
  file?: string;
  prereq?: SmokePrereq[];
  /** Per-script timeout override in ms (default 180000). */
  timeoutMs?: number;
  note?: string;
}

const http = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "http", ...extra });
const limits = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "limits", timeoutMs: 300000, ...extra });
const lib = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "lib", ...extra });
const ui = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "ui", file: `${id}.mjs`, timeoutMs: 240000, ...extra });
const infra = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "infra", timeoutMs: 300000, ...extra });

export const SMOKE_MANIFEST: SmokeEntry[] = [
  // ── lib: no server ───────────────────────────────────────────────────
  // 已退役（2026-12-22）：test-2fa / test-chunker / test-conversation /
  // test-hybrid-search / test-strip-html / test-fallback 的断言已并入
  // src/lib/** 单测（security/totp+qr+store、rag/{chunker,conversation-context,
  // hybrid-search,reranker,query-rewrite,retriever,parser}、auth/kb/admin store）；
  // test-is-scanned 的纯函数判定迁至 rag/ocr.test.ts。
  lib("test-agent-graph"),
  // V6：test-chat-markdown 退役——原脚本 SSR 渲染的 React ChatMarkdown 组件
  // 已随 Next 页面层删除；等价断言迁移为 frontend/src/lib/markdown.test.ts
  //（frontend 包 vitest，CI frontend job 执行）。
  lib("test-cleanup"),
  lib("test-external-sources"),
  lib("test-i18n-coverage", { note: "fails the build on residual hardcoded Chinese in src/app + src/components" }),
  lib("test-logging-sink"),
  lib("test-parser", { note: "self-skips the OCR assertions when .tessdata/ packs are absent" }),
  lib("test-routing", { note: "self-skips the OCR assertion when .tessdata/ packs are absent" }),
  lib("test-sentry"),
  lib("verify-imports"),

  // ── http: live server (demo mode) ────────────────────────────────────
  // Order matters: scripts with side effects on the shared in-memory store
  // (test-2fa-http enables 2FA for admin) or that deliberately exhaust a
  // rate-limit window (test-rate-limit) run LAST.
  http("test-audit-encrypt"),
  http("test-chat-enhance"),
  http("test-chunked-upload"),
  http("test-global-search"),
  http("test-graph-rag"),
  http("test-kb-permissions"),
  http("test-kb-share", {
    note: "库级公开分享：密码/过期/次数/撤销 + private 文档隐藏 + passwordHash 不泄露",
  }),
  http("test-team-admin", {
    note: "相对权限/角色同步/KB 共享权限/封禁即时生效；脚本内恢复所有种子角色与状态",
  }),
  http("test-team-activity", {
    note: "团队活动流（审计合并/分类/搜索/CSV）+ 角色变更通知 + 通知 SSE + 偏好静音",
  }),
  http("test-logging", { note: "static scan for console.* in server code + /api/admin/logs" }),
  http("test-monitoring"),
  http("test-multimodal", { note: "image-text assertions self-skip when OCR packs are absent" }),
  http("test-openapi"),
  // V6：test-pwa 退役——原脚本探活 :3000 的页面路径（Next 页面层已删）；
  // 真 SW 注册/缓存验证已由 ui 组 test-mobile-pwa（打 preview）以 27/27 覆盖。
  http("test-realtime"),
  http("test-report-enhance"),
  http("test-sdk", { prereq: ["go", "python"], note: "runs the JS/Python/Go SDKs against the live server" }),
  http("test-theme"),
  http("test-webhooks", {
    note: "registers a receiver on 127.0.0.1 - needs SSRF_ALLOW_PRIVATE_HOSTS=true on the server and NODE_ENV=development (dev/test only; any other NODE_ENV stays strict)",
  }),
  http("test-workspaces"),

  // ── limits: server must run the DOCUMENTED default tiers ─────────────
  // (anon 20 < kb 60 < user 200 < key 500). The script aligns the admin-store
  // user tier with the env value itself, then restores the demo default.
  limits("test-rate-limit", {
    note: "asserts the tier ordering anon 20 < kb 60 < user 200 < key 500 - run against a server with .env.example defaults, not a raised window",
  }),
  http("test-2fa-http", {
    note: "STATEFUL: leaves admin@knowledgeai.dev with 2FA enabled in the server's in-memory store - keep it LAST in the group, and restart `pnpm dev` before re-running the suite",
  }),

  // ── ui: server + Chrome via CDP ──────────────────────────────────────
  ui("test-chat-enhance-ui", { prereq: ["chrome"] }),
  ui("test-global-search-ui", { prereq: ["chrome"] }),
  ui("test-graph-ui", { prereq: ["chrome"] }),
  ui("test-i18n", { prereq: ["chrome"] }),
  ui("test-mobile-pwa", { prereq: ["chrome"] }),
  ui("test-monitoring-ui", { prereq: ["chrome"] }),
  ui("test-multimodal-ui", { prereq: ["chrome"] }),
  ui("test-theme-ui", { prereq: ["chrome"] }),
  ui("test-widget-ui", { prereq: ["chrome"] }),

  // ── infra: brings its own server / external dependency ───────────────
  infra("test-single-image", {
    note: "单镜像静态承载：/ -> home.html、SPA fallback、/api 不被吞、安全响应头（需要 pnpm build 产物）",
  }),
  infra("test-health", { note: "spawns a second production server to assert the 503 degraded path" }),
  infra("test-integrations", { note: "spawns its own low-rate-limit :3100 instance (explicit CORS allowlist); the F17 assertions on :3000 expect production mode" }),
  infra("test-oauth", { note: "mock OIDC server on :5092 + instance on :3100" }),
  infra("test-ocr-image", { prereq: ["ocr"] }),
  infra("test-ocr-scanned-pdf", { prereq: ["ocr"] }),
  infra("test-persistence", { prereq: ["db"] }),
  infra("test-storage-s3", {
    prereq: ["s3"],
    note: "MinIO/S3 全链路：save → 处理阶段回读（#161 回归）→ delete；未配置 S3_* 时 SKIP",
  }),
  infra("test-sync", { note: "mock Notion/Confluence servers on :5090/:5091 + instance on :3100" }),
  infra("test-vscode", { note: "starts its own instance on :3100" }),
];

export const SMOKE_GROUPS: SmokeGroup[] = ["lib", "http", "limits", "ui", "infra"];

/**
 * Groups `--group all` expands to. `limits` is intentionally excluded: it asserts
 * the documented DEFAULT rate-limit tiers (anon 20 < kb 60 < user 200 < key 500),
 * which conflicts with the `--elevate` that http/ui need to avoid 429 cascades in
 * a shared server window - run it explicitly with `--group limits`.
 */
export const SMOKE_ALL_GROUPS: SmokeGroup[] = ["lib", "http", "ui", "infra"];
