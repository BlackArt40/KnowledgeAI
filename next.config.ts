import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 本地启动：关闭 Next 16 每次 next dev 同步 AGENTS.md 托管块与升级提醒，
  // 避免改写本地 AGENTS.md（且 agent 环境下升级提醒会中断首次启动）。
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
  transpilePackages: ["@kai/shared"],
  output: "standalone",
  // 类型检查由 CI quality job 的 tsc --noEmit、frontend job 的 vue-tsc，以及
  // Dockerfile builder 阶段显式执行的 `tsc --noEmit && pnpm -C frontend typecheck`
  // 承担（2026-12-16 P0-3：镜像构建不在 CI 里，必须自带类型门禁）；next build
  // 内嵌的重复 tsc 每次多花 ~6s，跳过（2026-12-11 决策）。
  typescript: {
    ignoreBuildErrors: true,
  },
  // Fix Turbopack workspace-root inference when a stray lockfile exists in a
  // parent directory (e.g. ~/package-lock.json) - without this, dev can hang.
  turbopack: {
    root: __dirname,
  },
  // Runtime-resolved dependencies - not bundled, loaded via dynamic import at
  // runtime. Most are hard dependencies; only @aws-sdk/client-s3 is an
  // optionalDependency (graceful S3 fallback when absent). Prisma 7 的 driver
  // adapter 与 pg 也走运行时解析（adapter 自带连接池）。
  serverExternalPackages: ["@prisma/client", "@prisma/adapter-pg", "pg", "bullmq", "ioredis", "@aws-sdk/client-s3", "mammoth", "xlsx", "tesseract.js", "pdfjs-dist", "@napi-rs/canvas", "qrcode", "pino"],
  // 单镜像部署：Vue 构建产物在 public/，由 Next 同时服务页面与 API。
  // `/` 返回预渲染 home.html；其余页面走 SPA index.html。
  // API、Next 静态资源、public 子目录与 PWA 文件不参与 fallback。
  async rewrites() {
    return [
      { source: "/", destination: "/home.html" },
      {
        source:
          "/((?!api(?:/|$)|_next(?:/|$)|assets(?:/|$)|vendor(?:/|$)|widget(?:/|$)|icons(?:/|$)|sw\\.js$|sw-config\\.json$|manifest\\.webmanifest$|favicon\\.ico$|index\\.html$|home\\.html$).*)",
        destination: "/index.html",
      },
    ];
  },
  // 生产安全响应头
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // P5-1: camera=(self) so the mobile camera upload (capture attribute)
          // works; microphone / geolocation stay blocked.
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          // L-10: Content-Security-Policy - keep identical to the preview CSP
          // in frontend/vite.config.ts. 'unsafe-inline' stays in script-src
          // because Next emits inline hydration bootstrap scripts without
          // full nonce plumbing; 'unsafe-eval' is not needed by production
          // bundles. LLM API calls happen server-side, so browser connect-src
          // only needs 'self' (same-origin /api fetch + SSE). worker-src
          // allows self + blob workers; frame-ancestors 'none' mirrors XFO.
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob: https:",
              "font-src 'self' data:",
              "connect-src 'self'",
              "worker-src 'self' blob:",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              "object-src 'none'",
            ].join("; "),
          },
        ],
      },
    ];
  },
};

export default nextConfig;
