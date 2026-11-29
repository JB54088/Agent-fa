#!/usr/bin/env bash
# 部署 / 更新脚本：拉代码 → 装依赖 → 构建 → 迁移 → 重启
# 用法：sudo -u schoolradar /opt/school-radar/deploy/scripts/deploy.sh
set -Eeuo pipefail

APP_DIR="${APP_DIR:-/opt/school-radar}"
ENV_FILE="${ENV_FILE:-/etc/school-radar/web.env}"
SERVICE="${SERVICE:-school-radar-web}"
BRANCH="${BRANCH:-xiao}"

log() { printf '\n[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }

cd "$APP_DIR"

log "1/6 拉取代码（分支 $BRANCH）"
git fetch --prune origin
git checkout "$BRANCH"
git pull --ff-only origin "$BRANCH"
log "当前提交：$(git rev-parse --short HEAD) $(git log -1 --pretty=%s)"

log "2/6 安装依赖"
pnpm install --frozen-lockfile

log "3/6 构建前端（2C2G 机器限制堆内存，配合 swap 避免 OOM）"
NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}" pnpm run build

log "4/6 类型检查（失败即停止，避免带病上线）"
pnpm run typecheck

log "5/6 应用数据库迁移（只做增量，不会删数据）"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
pnpm run db:migrate

log "6/6 重启服务"
sudo systemctl restart "$SERVICE"
sleep 3
if curl -fsS --max-time 10 http://127.0.0.1:3000/api/health/ready | grep -q '"database":"connected"'; then
  log "部署完成，健康检查通过"
else
  log "健康检查未通过，请查看：journalctl -u $SERVICE -n 80"
  exit 1
fi
