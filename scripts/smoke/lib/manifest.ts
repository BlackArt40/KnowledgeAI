// Inventory of the acceptance smoke scripts, consumed by scripts/smoke/run-all.ts.
//
// Groups describe the runtime prerequisite:
//   lib    - pure library / real parser checks, no server
//   limits - needs the server running the DOCUMENTED default rate-limit tiers
//            (anon 20 / kb 60 / user 200 / key 500) - run it in its own step,
//            never alongside a server whose limits were raised for the suite
//   infra  - needs its own extra server/credentials (DB, S3, mock OIDC...).
//            The smoke-infra CI job builds and runs `pnpm start`, then invokes
//            --group infra; scripts that need isolation spawn their own :3100.
//
// 2026-12-30 精简：http / ui 两组已退役（核心断言由 Vitest 路由/库单测与
// Playwright e2e 承载），smoke 只保留 lib（真 OCR/格式解析）、limits（限流阶梯）
// 与 infra（真 S3/OIDC/DB/进程拓扑等外部协议）。
export type SmokeGroup = "lib" | "limits" | "infra";

export type SmokePrereq = "ocr" | "db" | "s3";

export interface SmokeEntry {
  id: string;
  group: SmokeGroup;
  prereq?: SmokePrereq[];
  /** Per-script timeout override in ms (default 180000). */
  timeoutMs?: number;
  note?: string;
}

const limits = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "limits", timeoutMs: 300000, ...extra });
const lib = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "lib", ...extra });
const infra = (id: string, extra: Partial<SmokeEntry> = {}): SmokeEntry => ({ id, group: "infra", timeoutMs: 300000, ...extra });

export const SMOKE_MANIFEST: SmokeEntry[] = [
  // ── lib: no server ───────────────────────────────────────────────────
  lib("test-parser", { note: "self-skips the OCR assertions when .tessdata/ packs are absent" }),

  // ── limits: server must run the DOCUMENTED default tiers ─────────────
  limits("test-rate-limit", {
    note: "asserts the tier ordering anon 20 < kb 60 < user 200 < key 500 - run against a server with .env.example defaults, not a raised window",
  }),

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

export const SMOKE_GROUPS: SmokeGroup[] = ["lib", "limits", "infra"];

/**
 * Groups `--group all` expands to. `limits` is intentionally excluded: it asserts
 * the documented DEFAULT rate-limit tiers (anon 20 < kb 60 < user 200 < key 500),
 * which conflicts with servers started with raised limits - run it explicitly with
 * `--group limits`.
 */
export const SMOKE_ALL_GROUPS: SmokeGroup[] = ["lib", "infra"];
