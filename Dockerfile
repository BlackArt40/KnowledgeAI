# ── 阶段 1：依赖安装 ──
FROM node:22-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# postinstall (node scripts/tools/copy-swagger-ui.mjs) runs during install
COPY scripts/tools/copy-swagger-ui.mjs ./scripts/tools/copy-swagger-ui.mjs
RUN pnpm install --frozen-lockfile
# Prisma 7 的 CLI 配置在根目录 prisma.config.ts（package.json#prisma 已移除）。
# compose 的 migrate 服务与 CI 的迁移镜像都以本阶段为 target：缺这个文件时
# `npx prisma migrate deploy` 直接报 datasource.url 未配置，全栈起不来。
# prisma/（schema + migrations）同时放进镜像，迁移内容只取决于镜像层，不依赖
# 部署机上检出目录是否最新；放在 install 之后，迁移改动不会让依赖层缓存失效。
COPY prisma.config.ts ./prisma.config.ts
COPY prisma ./prisma

# ── 阶段 2：构建 ──
FROM node:22-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Re-run the postinstall copy: `COPY . .` replaces ./public with the local
# tree, which may lack the gitignored public/vendor/swagger-ui/ output.
RUN node scripts/tools/copy-swagger-ui.mjs
# Generate the Prisma client before build - `next build` type-checks imports of
# @prisma/client and CI runs `npx prisma generate` explicitly for the same reason.
RUN npx prisma generate
RUN pnpm build
# Bundle the worker entrypoint into a standalone worker.mjs that resolves the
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

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# 批 3: 镜像自带的健康检查指向 readiness（依赖连通性），不再是永远 200 的
# liveness——`docker run` / blue-green 的接管判断据此发现"进程活着但依赖挂了"。
# 纯 liveness 仍由 /api/health 提供，外部监控需要独立存活信号时打它。
# worker 容器无 HTTP 端口：compose 与 blue-green 都对它禁用了这套检查。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/api/health/ready || exit 1

CMD ["node", "server.js"]
