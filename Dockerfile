# ── 阶段 1：依赖安装 ──
FROM node:22-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Workspace 包清单必须在 install 之前就位：pnpm 只按磁盘上存在的
# package.json 解析 workspace（frontend / packages/shared 缺清单时根依赖
# `@kai/shared: workspace:*` 无法解析，且前端依赖不会进 node_modules）。
COPY frontend/package.json ./frontend/package.json
COPY packages/shared/package.json ./packages/shared/package.json
# postinstall (node scripts/tools/copy-swagger-ui.mjs) runs during install
COPY scripts/tools/copy-swagger-ui.mjs ./scripts/tools/copy-swagger-ui.mjs
RUN pnpm install --frozen-lockfile
# Prisma 7 的 CLI 配置入口：migrate 服务基于 deps 阶段镜像运行
# `prisma migrate deploy`，缺少该文件会报 datasource.url is required。
COPY prisma.config.ts ./prisma.config.ts

# ── 阶段 2：构建 ──
FROM node:22-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
# Workspace 包的 node_modules（symlink 指向根 node_modules/.pnpm）也必须从
# deps 层带过来；只复制根 node_modules 时 `pnpm -C frontend build` /
# `vue-tsc` 找不到 vite / vue-tsc / element-plus 等前端依赖。
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/frontend/node_modules ./frontend/node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Re-run the postinstall copy: `COPY . .` replaces ./public with the local
# tree, which may lack the gitignored public/vendor/swagger-ui/ output.
RUN node scripts/tools/copy-swagger-ui.mjs
# Generate the Prisma client before build - `next build` type-checks imports of
# @prisma/client and CI runs `npx prisma generate` explicitly for the same reason.
RUN npx prisma generate
# 类型门禁（2026-12-16 审查 P0-3）：next.config.ts 关闭了 next build 内嵌的
# tsc（省 ~6s，改由 CI 的 quality / frontend job 分别跑 tsc --noEmit 与
# vue-tsc）。镜像构建链路不在 CI 里，所以这里必须显式补上，否则 docker build
# 产出的镜像可以带类型错误上线。
RUN pnpm exec tsc --noEmit && pnpm -C frontend typecheck
RUN pnpm build
# Bundle the worker entrypoint into a standalone worker.js that resolves the
# @/ path alias via tsconfig and marks bullmq/ioredis/prisma as external
# (they are provided by the standalone node_modules at runtime).
# @napi-rs/canvas is external too: bundling it would pull its native .node
# binary into the bundle ("No loader is configured for .node files"), while
# Next's standalone trace already ships it in node_modules for the worker's
# dynamic import in src/lib/rag/ocr.ts.
# Prisma 7 的 client / driver adapter 是 ESM 包，worker bundle 同步改成 ESM
# （.mjs 后缀显式声明模块格式，不依赖运行时 package.json 的 type）。
RUN pnpm exec esbuild worker.ts --bundle --platform=node --format=esm \
    --outfile=worker.mjs \
    --alias:@=./src \
    --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' \
    --external:bullmq --external:ioredis --external:@prisma/client \
    --external:@prisma/adapter-pg --external:pg \
    --external:@aws-sdk/client-s3 \
    --external:@napi-rs/canvas
# Next 16 (Turbopack) standalone 输出会把整个项目源码一并复制（框架行为）。
# 生成一个只含运行时文件的干净副本，runner 从它 COPY——直接把源码层带进
# 镜像的话，后续 RUN rm 无法释放分层空间（镜像会大几百 MB）。
# 剥离清单需随仓库演化维护——frontend/（Vue 重写源码）等均为纯构建资产，
# 运行时只需 server.js + package.json + node_modules + 编译产物 .next + public/。
RUN cp -a /app/.next/standalone /app/standalone-clean && \
    rm -rf /app/standalone-clean/src /app/standalone-clean/tests /app/standalone-clean/e2e \
    /app/standalone-clean/sdk /app/standalone-clean/integrations \
    /app/standalone-clean/frontend \
    /app/standalone-clean/playwright-report \
    /app/standalone-clean/scripts /app/standalone-clean/Dockerfile /app/standalone-clean/docker-compose.yml \
    /app/standalone-clean/AGENTS.md /app/standalone-clean/README.md \
    /app/standalone-clean/worker.ts /app/standalone-clean/next.config.ts \
    /app/standalone-clean/tsconfig.json /app/standalone-clean/tsconfig.tsbuildinfo \
    /app/standalone-clean/eslint.config.mjs \
    /app/standalone-clean/vitest.config.ts /app/standalone-clean/playwright.config.ts \
    /app/standalone-clean/pnpm-lock.yaml /app/standalone-clean/pnpm-workspace.yaml

# ── 阶段 3：运行（极简镜像） ──
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# libc6-compat: glibc shims required by some bundled native modules on alpine.
RUN apk add --no-cache libc6-compat && \
    addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs && \
    # Upload dir: an empty named volume inherits this directory's owner on
    # first mount, so the non-root nextjs user can write uploads in compose
    # / k8s / blue-green deployments (EACCES otherwise).
    mkdir -p /app/.uploads && chown nextjs:nodejs /app/.uploads

COPY --from=builder /app/public ./public
# 干净副本：只含运行时文件（见 builder 阶段 standalone-clean 说明）
COPY --from=builder --chown=nextjs:nodejs /app/standalone-clean ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# The bundled worker.mjs lives at the repo root so its CWD matches server.js.
COPY --from=builder --chown=nextjs:nodejs /app/worker.mjs ./worker.mjs
# Next 16 standalone 输出把 @prisma/adapter-pg 的运行时文件 trace 进
# node_modules/.pnpm，但未建顶层 node_modules/@prisma/adapter-pg 链接；worker.mjs
# 以 external 方式 import 它，缺少顶层链接会 ERR_MODULE_NOT_FOUND 重启循环。
RUN mkdir -p node_modules/@prisma && \
    adapter_dir=$(find node_modules/.pnpm -maxdepth 1 -type d -name '@prisma+adapter-pg@*' | head -n 1) && \
    test -n "$adapter_dir" && \
    ln -s "../${adapter_dir#node_modules/}/node_modules/@prisma/adapter-pg" node_modules/@prisma/adapter-pg

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# P6-4: liveness probe - /api/health answers 200 while the process is alive
# (dependency connectivity is /api/health/ready, not part of container liveness).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
