#!/usr/bin/env bash
# 部署 / 更新脚本：拉代码 → 装依赖 → 构建 → 类型检查 → 迁移 →（可选）同步 OSS → 重启 → 健康检查
#
# 用法（用 root 执行即可，脚本内部会用 schoolradar 身份跑 git/pnpm，保证文件属主正确）：
#   sudo /opt/school-radar/deploy/scripts/deploy.sh
#
# 环境变量：
#   APP_DIR=/opt/school-radar  ENV_FILE=/etc/school-radar/web.env  BRANCH=xiao  SERVICE=school-radar-web
#   OSS_BUCKET=<bucket>  配置后构建完会自动把静态资源同步到 OSS（见 docs/cdn-setup.md）
set -Eeuo pipefail

APP_DIR="${APP_DIR:-/opt/school-radar}"
ENV_FILE="${ENV_FILE:-/etc/school-radar/web.env}"
SERVICE="${SERVICE:-school-radar-web}"
BRANCH="${BRANCH:-xiao}"
RUN_AS="${RUN_AS:-schoolradar}"

log() { printf '\n[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }

# 以应用用户执行（避免 node_modules/dist 变成 root 所有）
as_app() {
  if [ "$(id -un)" = "$RUN_AS" ]; then
    "$@"
  else
    sudo -u "$RUN_AS" -- "$@"
  fi
}

restart_service() {
  if [ "$(id -u)" -eq 0 ]; then systemctl restart "$SERVICE"; else sudo systemctl restart "$SERVICE"; fi
}

cd "$APP_DIR"
HEAD_BEFORE="$(as_app git rev-parse HEAD 2>/dev/null || echo none)"

log "1/7 拉取代码（分支 $BRANCH）"
as_app git fetch --prune origin
as_app git checkout "$BRANCH"
as_app git pull --ff-only "origin" "$BRANCH"
log "当前提交：$(as_app git rev-parse --short HEAD) $(as_app git log -1 --pretty=%s)"

# 本次 pull 可能把本脚本自身也更新了。bash 是按需读取脚本的，文件被替换后进程仍持有旧内容，
# 后续步骤会继续跑旧逻辑（曾因此让迁移拿不到 DATABASE_URL）。检测到变化就重新执行一遍。
if [ "${DEPLOY_REEXEC:-0}" != "1" ] && [ "$(as_app git rev-parse HEAD)" != "$HEAD_BEFORE" ]; then
  export DEPLOY_REEXEC=1
  log "代码已更新，重新执行部署脚本以加载最新内容"
  exec bash "$0" "$@"
fi

log "2/7 安装依赖"
as_app pnpm install --frozen-lockfile

log "3/7 构建前端（限堆内存，配合 swap 防止 2C2G 机器 OOM）"
NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}" as_app env NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}" pnpm run build

log "4/7 类型检查（失败即停止，避免带病上线）"
as_app pnpm run typecheck

log "5/7 应用数据库迁移（只做增量，不会删数据）"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
# sudo 默认会清空环境变量，这里显式把 DATABASE_URL 传进迁移进程
as_app env DATABASE_URL="${DATABASE_URL:-}" pnpm run db:migrate

log "6/7 同步静态资源到 OSS（未配置 OSS_BUCKET 时跳过）"
if [ -n "${OSS_BUCKET:-}" ]; then
  if OSS_BUCKET="$OSS_BUCKET" bash "$APP_DIR/deploy/scripts/oss-sync.sh"; then
    log "OSS 同步完成"
  else
    # 同步失败不阻断发布：nginx 仍会把 /assets/ 代理到本机应用
    log "OSS 同步失败，静态资源继续由 ECS 提供"
  fi
else
  log "未配置 OSS_BUCKET，跳过"
fi

log "7/7 重启服务"
restart_service
sleep 3
if curl -fsS --max-time 10 http://127.0.0.1:3000/api/health/ready | grep -q '"database":"connected"'; then
  log "部署完成，健康检查通过"
else
  log "健康检查未通过，请查看：journalctl -u $SERVICE -n 80"
  exit 1
fi
