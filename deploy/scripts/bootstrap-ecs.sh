#!/usr/bin/env bash
# ECS 初始化脚本（Ubuntu 22.04 / 2C2G 也可），可重复执行。
#
# 做四件事：
#   1) 创建 2G swap（2 GiB 内存机器构建 Next 16 的必要条件，否则极易 OOM）
#   2) 安装 git/nginx/postgresql/build-essential、Node 22、pnpm 11
#   3) 创建运行用户 schoolradar 与目录 /opt/school-radar
#   4) 打印下一步（第 2 步建库、第 3 步环境变量都在 deploy/README.md）
#
# 用法：sudo bash /opt/school-radar/deploy/scripts/bootstrap-ecs.sh
set -Eeuo pipefail

log() { printf '\n\033[1;36m[%s]\033[0m %s\n' "$(date '+%H:%M:%S')" "$*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 或 sudo 执行" >&2
  exit 1
fi

# ---------- 1. swap ----------
MEM_MB=$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)
log "物理内存 ${MEM_MB}MB"
if [ "$MEM_MB" -lt 3500 ] && ! swapon --show | grep -q '/swapfile'; then
  log "内存偏小，创建 2G swap"
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  # 2G 内存 + 构建时倾向使用 swap，避免 OOM Killer 直接杀掉 node
  sysctl -w vm.swappiness=30 >/dev/null || true
  grep -q '^vm.swappiness' /etc/sysctl.conf || echo 'vm.swappiness=30' >> /etc/sysctl.conf
  log "swap 已启用：$(swapon --show=NAME,SIZE --noheadings | tr -s ' ')"
else
  log "跳过 swap（内存足够或已存在）"
fi

# ---------- 2. 系统依赖 ----------
log "安装系统依赖"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends \
  git curl ca-certificates build-essential nginx postgresql postgresql-contrib \
  rsync unzip gzip

if ! command -v node >/dev/null 2>&1; then
  log "安装 Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v
log "启用 pnpm 11"
corepack enable
corepack prepare pnpm@11.28.5 --activate
pnpm -v

# ---------- 3. 运行用户与目录 ----------
if ! id -u schoolradar >/dev/null 2>&1; then
  log "创建运行用户 schoolradar"
  useradd -r -m -s /bin/bash schoolradar
fi
mkdir -p /opt/school-radar /etc/school-radar
chown -R schoolradar:schoolradar /opt/school-radar
chmod 700 /etc/school-radar

if [ -d /opt/school-radar/.git ]; then
  log "代码目录已存在，跳过 clone"
else
  log "克隆代码（分支 xiao）"
  sudo -u schoolradar git clone https://github.com/JB54088/Agent-fa.git /opt/school-radar
  sudo -u schoolradar git -C /opt/school-radar checkout xiao
fi
chmod +x /opt/school-radar/deploy/scripts/*.sh || true

# ---------- 4. 提示 ----------
log "初始化完成，接下来："
cat <<'EOS'

  2) 建库：
     sudo -u postgres psql -c "CREATE ROLE school_radar LOGIN PASSWORD '强密码';"
     sudo -u postgres psql -c "CREATE DATABASE school_radar OWNER school_radar ENCODING 'UTF8' TEMPLATE template0;"

  3) 配置环境变量：
     sudo cp /opt/school-radar/deploy/env/web.env.example       /etc/school-radar/web.env
     sudo cp /opt/school-radar/deploy/env/db-bridge.env.example /etc/school-radar/db-bridge.env
     sudo chmod 600 /etc/school-radar/*.env
     sudo nano /etc/school-radar/web.env

  4) 继续执行 deploy/README.md 的第 4 步（安装依赖 + 构建 + 迁移 + 初始化管理员）
EOS
