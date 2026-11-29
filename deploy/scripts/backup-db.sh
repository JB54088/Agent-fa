#!/usr/bin/env bash
# 每日数据库备份：pg_dump 全库 → gzip → 保留 14 天
# 用法：school-radar-backup（由 /etc/cron.d/school-radar-backup 每天 03:30 调用）
set -Eeuo pipefail
cd /

BACKUP_DIR="${BACKUP_DIR:-/var/backups/school-radar}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
DB_NAME="${DB_NAME:-school_radar}"
STAMP="$(date '+%Y%m%d-%H%M%S')"
TARGET="$BACKUP_DIR/${DB_NAME}-${STAMP}.sql.gz"

mkdir -p "$BACKUP_DIR"

# 用 postgres 系统用户执行（peer 认证），避免把密码写进脚本
sudo -u postgres pg_dump --no-owner --no-privileges "$DB_NAME" | gzip -9 > "$TARGET"
chmod 600 "$TARGET"

# 校验备份非空且能解压
if [ ! -s "$TARGET" ] || ! gzip -t "$TARGET"; then
  echo "[backup] 备份文件异常：$TARGET" >&2
  exit 1
fi

# 清理过期备份
find "$BACKUP_DIR" -name "${DB_NAME}-*.sql.gz" -mtime "+${RETENTION_DAYS}" -delete

echo "[backup] $(date '+%F %T') 完成：$TARGET ($(du -h "$TARGET" | cut -f1))，保留 ${RETENTION_DAYS} 天"
