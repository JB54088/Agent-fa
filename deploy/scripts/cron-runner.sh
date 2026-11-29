#!/usr/bin/env bash
# 定时任务调度器：依次调用应用的 cron 端点（带 Bearer 鉴权）。
# 由 systemd timer 每小时触发；端点内部有 job_locks 租约锁，重复触发不会并发执行。
set -uo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
SECRET="${CRON_SECRET:-${INITIAL_SYNC_SECRET:-}}"

if [ -z "$SECRET" ]; then
  echo "[cron] 缺少 CRON_SECRET，跳过（检查 /etc/school-radar/web.env）" >&2
  exit 1
fi

# 每小时：截止提醒 + 增量同步
# 每天 03:10 左右：来源同步（用小时判断，简单可靠，不额外依赖）
run() {
  local name="$1" path="$2" token="$3"
  local code body
  body="$(curl -sS --max-time 900 -o /tmp/school-radar-cron.out -w '%{http_code}' \
    -X POST -H "Authorization: Bearer ${token}" "${BASE_URL}${path}" 2>&1)" || true
  code="$body"
  echo "[cron] ${name} -> HTTP ${code} $(head -c 300 /tmp/school-radar-cron.out 2>/dev/null)"
  case "$code" in
    200|409) return 0 ;;   # 409 = 已有实例在跑，属正常
    *) return 1 ;;
  esac
}

fail=0
run "deadline-reminders" "/api/cron/recruitment-deadline-reminders" "$SECRET" || fail=1
run "incremental-sync"   "/api/cron/incremental-sync"                "$SECRET" || fail=1

if [ "$(date '+%H')" = "03" ] && [ "$(date '+%M')" -lt 10 ]; then
  run "agent-fa-sync" "/api/cron/agent-fa-sync" "$SECRET" || fail=1
fi

rm -f /tmp/school-radar-cron.out
exit "$fail"
