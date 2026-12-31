#!/usr/bin/env bash
# ===========================================================================
# KnowledgeAI 生产部署脚本（ADR-0011 单副本 compose 部署）
#
# 架构事实（不承诺零停机）：
#   本系统为 ADR-0011 明确的**单副本**架构（内存态为读事实源、进程间内存不共享，
#   生产 replicas=1）。本脚本用 docker compose 重建 app 与 worker 容器，切换瞬间
#   存在**秒级维护窗口**——这不是蓝绿部署，也不做备用端口双实例并行接管。
#
# 回滚边界（务必知悉）：
#   失败自动回滚只回滚 app / worker 的**容器镜像代码**到切换前记录的 PREV_IMAGE，
#   **不会**自动回退已经执行的 `prisma migrate deploy` 数据库 schema 迁移。
#   因此上线迁移必须向后兼容（推荐 expand-contract：先扩字段/加表，代码全量切换
#   后再清理旧列）；若含破坏性变更，需人工按迁移预案恢复数据库。
#
# 部署顺序：
#   1. 记录当前运行中 app 容器镜像引用 PREV_IMAGE（供失败回滚）。
#   2. `docker compose pull app worker` 拉取目标镜像（失败立即退出，不动旧容器）。
#   3. `docker compose run --rm migrate` 执行 prisma migrate deploy（失败中止，不切 app）。
#   4. `KAI_IMAGE=<目标> docker compose up -d --no-build app worker` 切换应用与 worker
#      （不停 postgres / redis 数据服务；worker 由 compose 以 `node worker.mjs` 启动，
#      重启策略由 compose `restart: unless-stopped` 保证）。
#   5. 轮询 readiness URL（默认 /api/health/ready，非 liveness /api/health）直到 HTTP 200，
#      同时检查 app 容器未进入 exited / dead / restarting 崩溃循环。
#   6. 任一切换/就绪失败：若 PREV_IMAGE 非空则回滚 app/worker 并复查 readiness；无论回滚
#      是否成功，脚本最终均以非零码退出并打印明确结论。
#
# 用法：
#   deploy.sh [image:tag]
#     image:tag  目标 app/worker 镜像引用（位置参数优先，其次环境变量 KAI_IMAGE）
#
# 环境变量：
#   KAI_IMAGE                目标镜像引用（未传位置参数时必填）
#   KAI_ENV_FILE             传给 compose `--env-file` 与服务 `env_file` 的环境文件；
#                            默认依次探测仓库根 .env.local、.env；两者皆无则报错退出。
#   KAI_COMPOSE_FILE         compose 文件路径（默认仓库根 docker-compose.yml）
#   KAI_READINESS_URL        readiness 检查 URL
#                            （默认 http://127.0.0.1:${PORT:-3000}/api/health/ready）
#   KAI_READINESS_TIMEOUT    readiness 等待超时秒数（默认 120）
#   KAI_ROLLBACK_TIMEOUT     回滚后 readiness 等待超时秒数（默认取 KAI_READINESS_TIMEOUT）
#   KAI_POLL_INTERVAL_S      轮询间隔秒数（默认 3，支持小数如 0.5）
#   PORT                     宿主机映射端口（默认 3000，仅用于拼默认 readiness URL）
#
# 说明：
#   - 不额外发布任何端口，更不会把调试端口绑到 0.0.0.0。
#   - 通过 `docker compose --env-file` + 导出 `KAI_ENV_FILE` 保证 compose 插值与
#     服务 env_file 一致，DATABASE_URL / REDIS_URL 覆盖与根 docker-compose.yml 对齐。
#
# 退出码：0 = 部署且 readiness 通过；1 = 参数/环境错误、拉取/迁移/切换/readiness 失败
#         （后两者已尝试回滚，回滚结果见输出日志）。
# ===========================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

log() {
  echo "[deploy] $*"
}

fail() {
  echo "[deploy] ERROR: $*" >&2
  exit 1
}

TARGET_IMAGE="${1:-${KAI_IMAGE:-}}"
if [ -z "${TARGET_IMAGE}" ] || [ "${TARGET_IMAGE#-}" != "${TARGET_IMAGE}" ]; then
  fail "target image required: pass as positional argument or KAI_IMAGE (e.g. ghcr.io/org/knowledgeai:prod-<tag>)"
fi

COMPOSE_FILE="${KAI_COMPOSE_FILE:-${REPO_ROOT}/docker-compose.yml}"
[ -f "${COMPOSE_FILE}" ] || fail "compose file not found: ${COMPOSE_FILE}"
COMPOSE_FILE="$(cd "$(dirname "${COMPOSE_FILE}")" && pwd)/$(basename "${COMPOSE_FILE}")"

if [ -n "${KAI_ENV_FILE:-}" ]; then
  [ -f "${KAI_ENV_FILE}" ] || fail "KAI_ENV_FILE not found: ${KAI_ENV_FILE}"
  ENV_FILE="$(cd "$(dirname "${KAI_ENV_FILE}")" && pwd)/$(basename "${KAI_ENV_FILE}")"
elif [ -f "${REPO_ROOT}/.env.local" ]; then
  ENV_FILE="${REPO_ROOT}/.env.local"
elif [ -f "${REPO_ROOT}/.env" ]; then
  ENV_FILE="${REPO_ROOT}/.env"
else
  fail "no env file found (set KAI_ENV_FILE or create ${REPO_ROOT}/.env.local or ${REPO_ROOT}/.env)"
fi

PORT="${PORT:-3000}"
READINESS_URL="${KAI_READINESS_URL:-http://127.0.0.1:${PORT}/api/health/ready}"
READINESS_TIMEOUT_S="${KAI_READINESS_TIMEOUT:-120}"
ROLLBACK_TIMEOUT_S="${KAI_ROLLBACK_TIMEOUT:-${READINESS_TIMEOUT_S}}"
POLL_INTERVAL_S="${KAI_POLL_INTERVAL_S:-3}"

for t in "${READINESS_TIMEOUT_S}" "${ROLLBACK_TIMEOUT_S}"; do
  case "${t}" in
    '' | *[!0-9]*) fail "timeout values must be non-negative integers (got: ${t})" ;;
  esac
done

ACTIVE_IMAGE="${TARGET_IMAGE}"
PREV_IMAGE=""

# 所有 compose 调用统一带上项目 env_file、KAI_ENV_FILE 与当前目标镜像引用，
# 避免 DB/Redis 等变量插值与 compose service env_file 不一致。
compose() {
  KAI_IMAGE="${ACTIVE_IMAGE}" KAI_ENV_FILE="${ENV_FILE}" \
    docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

# 轮询 readiness（HTTP 200 才算就绪；starting / liveness 都不算），并检查容器状态。
wait_ready() {
  local timeout_s="$1"
  local deadline=$(( $(date +%s) + timeout_s ))
  local cid state code

  while :; do
    cid="$(compose ps -q app 2>/dev/null | head -n 1 || true)"
    if [ -n "${cid}" ]; then
      state="$(docker inspect --format='{{.State.Status}}' "${cid}" 2>/dev/null || echo unknown)"
      case "${state}" in
        exited | dead | restarting)
          echo "[deploy] app container ${cid} is in crash/stopped state (${state})" >&2
          return 1
          ;;
      esac
    fi

    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${READINESS_URL}" 2>/dev/null || true)"
    if [ "${code}" = "200" ]; then
      return 0
    fi

    if [ "$(date +%s)" -ge "${deadline}" ]; then
      echo "[deploy] readiness check timed out after ${timeout_s}s (url=${READINESS_URL}, last_status=${code:-none})" >&2
      return 1
    fi
    sleep "${POLL_INTERVAL_S}"
  done
}

rollback() {
  local reason="$1"
  echo "[deploy] DEPLOY FAILED: ${reason}" >&2
  if [ -z "${PREV_IMAGE}" ]; then
    echo "[deploy] no previous running app image recorded; cannot roll back automatically. Manual intervention required." >&2
    exit 1
  fi

  log "rolling back app/worker to previous image: ${PREV_IMAGE} (DB migrations are NOT reverted)"
  ACTIVE_IMAGE="${PREV_IMAGE}"
  local rollback_ready=0
  if compose up -d --no-build app worker; then
    if wait_ready "${ROLLBACK_TIMEOUT_S}"; then
      rollback_ready=1
    fi
  else
    echo "[deploy] rollback compose up failed for image ${PREV_IMAGE}" >&2
  fi

  if [ "${rollback_ready}" = "1" ]; then
    log "rollback succeeded: previous image ${PREV_IMAGE} is serving readiness again"
  else
    echo "[deploy] rollback FAILED or readiness not confirmed for ${PREV_IMAGE}. Manual intervention required!" >&2
  fi
  exit 1
}

# 1) 记录旧 app 镜像引用（首次部署无旧容器时 PREV_IMAGE 留空）
APP_CID="$(compose ps -q app 2>/dev/null | head -n 1 || true)"
if [ -n "${APP_CID}" ]; then
  PREV_IMAGE="$(docker inspect --format='{{.Config.Image}}' "${APP_CID}" 2>/dev/null || true)"
fi
log "current app image: ${PREV_IMAGE:-<none>} ; target image: ${TARGET_IMAGE}"
log "compose file: ${COMPOSE_FILE} ; env file: ${ENV_FILE}"
log "note: single-replica deployment (ADR-0011) has a brief maintenance window during container recreation"

# 2) 拉取新镜像（拉不动直接退出，旧容器不动）
if ! compose pull app worker; then
  fail "docker compose pull failed for ${TARGET_IMAGE}; existing containers left untouched"
fi

# 3) 数据库迁移（失败中止，不切换 app/worker；已执行迁移不回滚）
if ! compose run --rm migrate; then
  fail "prisma migrate deploy failed; app/worker NOT switched (check DB migration state before retrying)"
fi

# 4) 切换 app + worker（不重建/停止 postgres、redis 数据服务）
if ! compose up -d --no-build app worker; then
  rollback "compose up failed for ${TARGET_IMAGE}"
fi

# 5) readiness 门：仅认 /api/health/ready 返回 HTTP 200 且容器未崩溃重启
if ! wait_ready "${READINESS_TIMEOUT_S}"; then
  rollback "new version failed readiness within ${READINESS_TIMEOUT_S}s (image=${TARGET_IMAGE})"
fi

log "deployment succeeded: ${TARGET_IMAGE} is ready at ${READINESS_URL}"
exit 0
