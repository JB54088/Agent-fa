# 阿里云 ECS 部署实录（Alibaba Cloud Linux 3 / RHEL 系）

> 本文是 **实际在阿里云 ECS（Alibaba Cloud Linux 3.2104，2 vCPU / 2 GiB / 40 G）** 上落地的记录，
> 与 `deploy/README.md`（Ubuntu/apt 版）互补：系统包管理器不同（`dnf` 而非 `apt`），
> Nginx 目录结构也不同（`/etc/nginx/conf.d/*.conf`，无 `sites-available`）。

## 部署后的进程与端口

| 组件 | 说明 | 监听 |
| --- | --- | --- |
| `nginx` | 反向代理、静态缓存、真实 IP 透传 | `0.0.0.0:80` |
| `school-radar-web` | Next.js（vinext）生产服务：页面 + `/api` 接口 | `127.0.0.1:3000` |
| `school-radar-db-bridge` | Neon HTTP → PostgreSQL 桥接 | `127.0.0.1:55433` |
| `postgresql` 13 | 数据库（用户数据） | `127.0.0.1:5432` |
| `school-radar-cron.timer` | 每小时：截止提醒 + 增量同步；每天 03:05：来源同步 | 无端口 |

代码目录 `/opt/school-radar`，配置 `/etc/school-radar/{web.env,db-bridge.env}`，备份 `/var/backups/school-radar/`。

## 一、系统初始化（dnf）

```bash
# 2 GiB 内存必须开 swap，否则构建 Next 16 会 OOM
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

dnf install -y git nginx postgresql-server postgresql-contrib tar xz
postgresql-setup --initdb
systemctl enable --now postgresql

# Node 22（NodeSource） + pnpm 11
curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
dnf install -y nodejs
corepack enable && corepack prepare pnpm@11.28.5 --activate

# 运行用户与代码
useradd -r -m -s /bin/bash schoolradar
git clone -b xiao https://github.com/JB54088/Agent-fa.git /opt/school-radar
chown -R schoolradar:schoolradar /opt/school-radar
```

## 二、数据库

```bash
su - postgres -c "psql -c \"CREATE ROLE school_radar LOGIN PASSWORD '强密码'\""
su - postgres -c "psql -c \"CREATE DATABASE school_radar OWNER school_radar ENCODING 'UTF8' TEMPLATE template0\""

# PostgreSQL 13 默认 password_encryption=md5，而 pg_hba 用 scram 会认证失败：
sed -i 's/^password_encryption.*/password_encryption = scram-sha-256/' /var/lib/pgsql/data/postgresql.conf
echo 'password_encryption = scram-sha-256' >> /var/lib/pgsql/data/postgresql.conf
sed -i -E 's/^(host +all +all +127\.0\.0\.1\/32 +).*/\1scram-sha-256/' /var/lib/pgsql/data/pg_hba.conf
systemctl reload postgresql
su - postgres -c "psql -c \"ALTER ROLE school_radar WITH PASSWORD '强密码'\""
```

## 三、环境变量

`/etc/school-radar/web.env`：

```ini
DATABASE_URL=postgres://school_radar:<密码>@127.0.0.1:5432/school_radar
NEON_LOCAL_ENDPOINT=http://127.0.0.1:55433/sql
ALLOW_LOCAL_DB_BRIDGE=true
AUTH_SESSION_SECRET=<openssl rand -hex 32>
ACTIVATION_CODE_ENCRYPTION_KEY=<openssl rand -base64 32>
COOKIE_SECURE=false
CRON_SECRET=<openssl rand -hex 24>
INITIAL_SYNC_SECRET=<openssl rand -hex 24>
MEMBERSHIP_ENFORCEMENT_ENABLED=false
```

`/etc/school-radar/db-bridge.env`：

```ini
DATABASE_URL=postgres://school_radar:<密码>@127.0.0.1:5432/school_radar
NEON_LOCAL_PROXY_PORT=55433
```

权限：目录 `750`、文件 `640`，属组 `schoolradar`（systemd 以该用户运行，需要能读）。

## 四、构建与迁移

```bash
cd /opt/school-radar
su schoolradar -s /bin/bash -c 'export COREPACK_ENABLE_DOWNLOAD_PROMPT=0; cd /opt/school-radar && pnpm install --frozen-lockfile'
# 2C2G 下限堆 1536MB，配合 swap（3 Mbps 带宽下 install 约 15–25 分钟，build 约 4–8 分钟）
su schoolradar -s /bin/bash -c 'cd /opt/school-radar && NODE_OPTIONS=--max-old-space-size=1536 pnpm run build'

set -a; . /etc/school-radar/web.env; set +a
pnpm run db:migrate            # 22 条迁移，73 张表

ADMIN_PHONE_1=138xxxxxxxx ADMIN_INITIAL_PASSWORD_1='一次性强密码' ADMIN_NAME_1='校招路标管理员' \
NODE_ENV=production ALLOW_LOCAL_DB_BRIDGE=true \
node --experimental-strip-types backend/scripts/init-admin.ts
```

## 五、systemd

```bash
cp /opt/school-radar/deploy/systemd/*.service /etc/systemd/system/
cp /opt/school-radar/deploy/systemd/*.timer   /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now school-radar-db-bridge school-radar-web school-radar-cron.timer
curl -s http://127.0.0.1:3000/api/health/ready    # {"ok":true,...,"database":"connected"}
```

> `StartLimitBurst` / `StartLimitIntervalSec` 必须写在 `[Unit]` 段，写在 `[Service]` 会被 systemd 忽略并告警。

## 六、Nginx（RHEL 风格）

`/etc/nginx/conf.d/school-radar.conf`：

```nginx
server {
    listen 80 default_server;
    server_name _;
    client_max_body_size 20m;

    location = /healthz { proxy_pass http://127.0.0.1:3000/api/health/ready; access_log off; }
    location /_next/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        expires 30d;
    }
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
}
```

**关键**：`/etc/nginx/nginx.conf` 自带一个 `listen 80; server_name _;` 的默认站点，
会和本文件冲突（`conflicting server name "_"`），需要把 nginx.conf 里那个 `server { ... }` 整块注释掉。

## 七、备份

```bash
install -m 755 /opt/school-radar/deploy/scripts/backup-db.sh /usr/local/bin/school-radar-backup
cat > /etc/cron.d/school-radar-backup <<'EOF'
30 3 * * * root /usr/local/bin/school-radar-backup >> /var/log/school-radar-backup.log 2>&1
EOF
```

备份脚本内部用 `sudo -u postgres pg_dump`，所以 cron 用户必须是 `root`（`schoolradar` 无法切到 postgres）。

## 八、排障要点

| 现象 | 原因 |
| --- | --- |
| `/api/health/ready` 返回 `database: unavailable` | 桥接没起，或 `web.env` 缺 `ALLOW_LOCAL_DB_BRIDGE=true` |
| 桥接日志 `ERR_MODULE_NOT_FOUND` | 还没跑 `pnpm install`（桥接脚本依赖 `pg`） |
| `psql` 报 `password authentication failed` | PG13 默认 md5 哈希 + hba 用 scram，需 `password_encryption=scram-sha-256` 后重设密码 |
| 外网打不开但本机 `curl 127.0.0.1` 正常 | **安全组没有放行 80**（本机 firewalld 默认未启用） |
| systemd 报 `Unknown lvalue 'StartLimitIntervalSec'` | 该指令属于 `[Unit]` 段 |
