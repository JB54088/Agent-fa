# 阿里云 ECS 部署手册（前后端分离部署）

> 若系统是 **Alibaba Cloud Linux 3 / CentOS / RHEL 系（dnf）**，请看 [README-aliyun-linux.md](README-aliyun-linux.md)，那份是实际在阿里云 ECS 上落地的记录。

目标：在阿里云 ECS（Ubuntu 22.04 / 单机 2C4G 起）上，把本项目拆成**两个独立服务**部署，并保证注册用户数据持久化、可备份、可恢复。

```text
                 ┌──────────────────────────── ECS ─────────────────────────────┐
  用户浏览器 ──►  │ Nginx :80/:443  ──►  前端/应用服务 school-radar-web (:3000)   │
                 │                          │                                   │
                 │                          ├─► 数据桥接 school-radar-db-bridge  │
                 │                          │      (:55433, 仅 127.0.0.1)        │
                 │                          │            │                       │
                 │                          │            └─► PostgreSQL :5432     │
                 │                          │                                   │
                 │                     后端任务 school-radar-cron (systemd timer) │
                 └──────────────────────────────────────────────────────────────┘
```

## 两个服务各自是什么

| 服务 | 内容 | 管理方式 | 端口 |
| --- | --- | --- | --- |
| **前端/应用服务** `school-radar-web` | Next.js（vinext）应用：页面 + `app/api` 接口层（BFF） | systemd，`vinext start` | 127.0.0.1:3000 |
| **后端任务服务** `school-radar-cron` | 定时任务调度：增量同步、截止提醒、来源同步 | systemd timer（每小时/每天） | 无（本地调用） |
| **数据层** `postgresql` + `school-radar-db-bridge` | PostgreSQL 16 + Neon HTTP 兼容桥接（应用用 HTTP 驱动） | systemd | 5432（仅本机）/ 55433（仅 127.0.0.1） |

> 说明：HTTP 接口（`/api/**`）按当前架构属于 Next 应用（BFF 模式），Web 进程同时提供页面与接口；
> **数据与后台任务**才是独立部署的后端服务。如果你要求「两个独立 HTTP 服务」，需要把 `frontend/app/api`
> 抽成单独的 Node 服务，那是一次大重构（约 40 个路由），可另行评估。

## 0. 前置检查（控制台）

- ECS 安全组放行：`22`（SSH）、`80`、`443`。**不要**放行 3000 / 5432 / 55433。
- 系统建议 Ubuntu 22.04 LTS，磁盘 ≥ 40G（截图里是 40G，够用）。
- 如需域名 + HTTPS：先把域名 A 记录指向 ECS 公网 IP，再执行第 7 步 certbot。

## 0.5 本机规格适配（你这台是 2 vCPU / 2 GiB / 3 Mbps）

2 GiB 内存构建 Next 16 很容易被 OOM Killer 杀掉，必须做两件事：

1. **建 2G swap**（`bootstrap-ecs.sh` 会自动做）；
2. **限制构建堆内存**：`NODE_OPTIONS=--max-old-space-size=1536 pnpm run build`（`deploy.sh` 已默认加上）。

预期：首次 `pnpm install` 约 3–6 分钟，`pnpm run build` 约 3–8 分钟（比 4G 机器慢，属正常）。
如果构建仍被 OOM 杀掉，改用「本地构建 + 上传产物」：

```bash
# 在本地（内存充足的机器）
pnpm install --frozen-lockfile && pnpm run build
# 上传到服务器（约 40–80MB）
rsync -az --delete frontend/dist/ schoolradar@<ECS_IP>:/opt/school-radar/frontend/dist/
```

之后在服务器上只跑 `pnpm run db:migrate` 并重启服务即可，不需要再构建。

3 Mbps 带宽意味着页面首次加载会偏慢（首屏约 300–600ms 额外传输），静态资源已由 Nginx 设置 30 天缓存。

## 1. 初始化机器

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl build-essential nginx postgresql postgresql-contrib

# Node 22（NodeSource）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v            # 需要 >= 22.13
sudo corepack enable
corepack prepare pnpm@11.28.5 --activate
pnpm -v

# 运行用户
sudo useradd -r -m -s /bin/bash schoolradar

# 代码目录
sudo mkdir -p /opt/school-radar && sudo chown schoolradar:schoolradar /opt/school-radar
sudo -u schoolradar git clone https://github.com/JB54088/Agent-fa.git /opt/school-radar
sudo -u schoolradar git -C /opt/school-radar checkout xiao
```

## 2. 创建数据库（用户数据就存在这里）

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE school_radar LOGIN PASSWORD '换成强密码';
CREATE DATABASE school_radar OWNER school_radar ENCODING 'UTF8' TEMPLATE template0;
SQL
```

- 数据目录默认 `/var/lib/postgresql/16/main`（apt 安装），持久化在系统盘；如以后扩容，迁到数据盘即可。
- **不要**在部署脚本里 DROP 数据库；本项目迁移（`0018`–`0021`）都是幂等增量。

## 3. 配置环境变量

```bash
sudo mkdir -p /etc/school-radar
sudo cp /opt/school-radar/deploy/env/web.env.example        /etc/school-radar/web.env
sudo cp /opt/school-radar/deploy/env/db-bridge.env.example  /etc/school-radar/db-bridge.env
sudo chmod 600 /etc/school-radar/*.env
sudo nano /etc/school-radar/web.env           # 填密码/密钥
sudo nano /etc/school-radar/db-bridge.env     # 填 DATABASE_URL
```

生成密钥：

```bash
openssl rand -hex 32   # AUTH_SESSION_SECRET
openssl rand -base64 32  # ACTIVATION_CODE_ENCRYPTION_KEY
openssl rand -hex 24   # CRON_SECRET / INITIAL_SYNC_SECRET
```

## 3.5 给脚本加执行权限（从 Windows 提交的文件默认没有 +x）

```bash
sudo chmod +x /opt/school-radar/deploy/scripts/*.sh
```

## 4. 安装依赖、迁移数据库、初始化管理员

```bash
sudo -u schoolradar bash -lc '
  cd /opt/school-radar
  pnpm install --frozen-lockfile
  pnpm run build
  set -a; . /etc/school-radar/web.env; set +a
  pnpm run db:migrate
'
```

首次建库后初始化管理员（手机号 + 初始密码只用于这一次）：

```bash
sudo -u schoolradar bash -lc '
  set -a; . /etc/school-radar/web.env; set +a
  cd /opt/school-radar
  ADMIN_PHONE_1=138xxxxxxxx ADMIN_INITIAL_PASSWORD_1="一次性强密码" \
  ADMIN_NAME_1="校招路标管理员" node --experimental-strip-types backend/scripts/init-admin.ts
'
```

> 初始化成功后，**从 `/etc/school-radar/web.env` 里删掉 `ADMIN_INITIAL_PASSWORD_1`**。

## 5. 启动系统服务

```bash
sudo cp /opt/school-radar/deploy/systemd/*.service /etc/systemd/system/
sudo cp /opt/school-radar/deploy/systemd/*.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now school-radar-db-bridge school-radar-web
sudo systemctl enable --now school-radar-cron.timer
systemctl status school-radar-web --no-pager
curl -s http://127.0.0.1:3000/api/health/ready
```

期望返回：`{"ok":true,...,"database":"connected"}`。

## 6. Nginx 反向代理

```bash
sudo cp /opt/school-radar/deploy/nginx/school-radar.conf /etc/nginx/sites-available/school-radar.conf
sudo ln -sf /etc/nginx/sites-available/school-radar.conf /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

此时用 `http://<ECS公网IP>/` 就能打开登录页。

## 7. HTTPS（有域名时强烈建议）

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d 你的域名
```

启用 HTTPS 后，把 `/etc/school-radar/web.env` 里的 `COOKIE_SECURE` 改成 `true` 并重启 web 服务
（`sudo systemctl restart school-radar-web`）。

## 8. 备份与恢复（用户数据）

`deploy/scripts/backup-db.sh` 已包含每日 `pg_dump`：

```bash
sudo cp /opt/school-radar/deploy/scripts/backup-db.sh /usr/local/bin/school-radar-backup
sudo chmod +x /usr/local/bin/school-radar-backup
sudo tee /etc/cron.d/school-radar-backup >/dev/null <<'EOF'
30 3 * * * schoolradar /usr/local/bin/school-radar-backup >> /var/log/school-radar-backup.log 2>&1
EOF
```

默认保留 14 天，落盘 `/var/backups/school-radar/`。恢复（灾难场景）：

```bash
sudo systemctl stop school-radar-web school-radar-cron.timer
gunzip -c /var/backups/school-radar/school_radar-YYYYmmdd-HHMMSS.sql.gz | sudo -u postgres psql school_radar
sudo systemctl start school-radar-web school-radar-cron.timer
```

> 想再稳一层：把备份目录同步到阿里云 OSS（`ossutil cp -r`），避免整机故障时数据一起丢。

## 9. 日常更新

```bash
sudo /opt/school-radar/deploy/scripts/deploy.sh
```

脚本内容：`git pull` → `pnpm install --frozen-lockfile` → `pnpm run build` → `pnpm run db:migrate` → 重启 web。
**不会**清库、不会删数据。

## 10. 查看日志与排障

```bash
journalctl -u school-radar-web -f
journalctl -u school-radar-db-bridge -f
journalctl -u school-radar-cron -n 100
sudo tail -f /var/log/nginx/error.log
```

常见问题：

| 现象 | 原因 / 处理 |
| --- | --- |
| `/api/health/ready` 返回 `database: unavailable` | 桥接服务没起（`systemctl status school-radar-db-bridge`），或 `web.env` 里缺 `ALLOW_LOCAL_DB_BRIDGE=true` |
| 登录 503 | 同上，接口层拿不到数据库 |
| 页面 502 | web 服务没起或端口不对：`journalctl -u school-radar-web -n 50` |
| 构建内存不足 | 2C4G 加 swap：`sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
