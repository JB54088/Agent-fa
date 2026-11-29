# 静态资源 CDN / OSS 加速配置指南

目标：把首屏 **123 KB 的静态资源**从 ECS 的 3 Mbps 带宽里挪走，让 ECS 只负责 HTML 与接口（每页约 10 KB），
承载能力可提升 5–10 倍。

## 前置结论（先看这条，避免走弯路）

- **阿里云 CDN 的加速域名在中国大陆必须完成 ICP 备案**。如果你还没有备案域名，**先用 OSS 默认域名直连**，
  效果已经能拿到 90%（静态资源不再占用 ECS 带宽），后续备案下来再挂 CDN 只需改一个域名。
- OSS 默认域名 `https://<bucket>.oss-cn-beijing.aliyuncs.com/...` 访问 JS/CSS 不受备案限制。

## 一、创建 OSS Bucket（控制台，2 分钟）

1. OSS 控制台 → Bucket 列表 → 创建 Bucket
2. 关键选项：
   - **地域**：华北 2（北京）——与 ECS 同地域，回源/直连都快
   - **读写权限**：**公共读**（静态资源要能匿名 GET）
   - 版本控制、日志按需
3. 创建后进入 Bucket → 数据安全 → **跨域设置（CORS）** → 添加规则：
   - 来源：`*`
   - 允许 Methods：`GET`、`HEAD`
   - 允许 Headers：`*`
   - 暴露 Headers：`ETag`
   - 缓存时间：`600`

> JS 是 `type="module"` 加载，跨域时**必须**有 CORS，否则浏览器会拒绝执行。

## 二、上传静态资源

在 ECS 上执行（脚本已随仓库提供）：

```bash
cd /opt/school-radar
OSS_BUCKET=你的bucket名 OSS_ENDPOINT=oss-cn-beijing.aliyuncs.com bash deploy/scripts/oss-sync.sh
```

脚本会：
- 首次自动安装 `ossutil`
- 把 `frontend/dist/client/assets/` 全量同步到 `oss://<bucket>/assets/`
- 给每个对象打上 `Cache-Control: public, max-age=2592000, immutable`

首次执行前需要在服务器上配置好 ossutil 的访问凭证（任选其一）：

```bash
# 方式一：交互式配置（推荐，凭证落在 ~/.ossutilconfig）
ossutil config

# 方式二：环境变量（RAM 子账号，权限只需 oss:PutObject / oss:GetObject / oss:ListObjects 于该 bucket）
export OSS_ACCESS_KEY_ID=...
export OSS_ACCESS_KEY_SECRET=...
```

## 三、让页面从 OSS 加载静态资源

应用不支持 `assetPrefix`（vinext 只支持 basePath），因此用 nginx 做 302 跳转，**不需要重新构建**：

```nginx
# /etc/nginx/conf.d/school-radar.conf
location /assets/ {
    # 文件带 hash，可长期缓存；这里直接 302 到 OSS，字节不再经过 ECS
    return 302 https://<bucket>.oss-cn-beijing.aliyuncs.com$request_uri;
    add_header Cache-Control "no-store";
}
```

然后：

```bash
nginx -t && systemctl reload nginx
```

验证：

```bash
curl -sI http://127.0.0.1$(curl -s --compressed http://127.0.0.1/login | grep -oE '/assets/[^"]+\.js' | head -1) | head -5
# 期望 HTTP/1.1 302 ... Location: https://<bucket>.oss-cn-beijing.aliyuncs.com/assets/...
curl -sI https://<bucket>.oss-cn-beijing.aliyuncs.com/assets/<某个文件> | grep -iE 'HTTP|cache-control'
# 期望 200 + Cache-Control: public, max-age=2592000, immutable
```

回滚：把该 location 换回 `proxy_pass http://127.0.0.1:3000;` 即恢复从 ECS 直出。

## 四、每次发版都要同步（已预置）

`deploy/scripts/oss-sync.sh` 是幂等的（`--update` 只传新增/变更），建议在 `deploy.sh` 末尾追加：

```bash
if [ -n "${OSS_BUCKET:-}" ]; then
  OSS_BUCKET="$OSS_BUCKET" bash "$APP_DIR/deploy/scripts/oss-sync.sh" || echo "[deploy] OSS 同步失败，静态资源仍由 ECS 提供"
fi
```

在 `/etc/school-radar/web.env` 里加一行 `OSS_BUCKET=你的bucket名` 即可自动生效；
未配置时静默跳过，不影响部署。

## 五、备案域名下来之后（可选，再快一档）

1. 阿里云 CDN 控制台 → 添加加速域名（如 `static.你的域名.com`），源站类型选 **OSS 域名**，指向该 bucket
2. 解析 CNAME 到 CDN 分配的域名
3. 把上面 nginx 里的 OSS 域名换成 CDN 域名

CDN 相比 OSS 直连的优势：全国边缘节点缓存、命中率高时首屏更快（尤其南方/西部用户）。

## 六、成本与效果

| 项 | 数值 |
| --- | --- |
| 首屏静态资源 | 123 KB（gzip 后） |
| 1000 人/天访问 | 约 123 MB/天 ≈ 3.7 GB/月 |
| OSS 外网流出 | 约 0.5 元/GB → **约 2 元/月** |
| ECS 带宽占用 | 每人每页从 123 KB 降到约 10 KB |
| 承载提升 | 约 5–10 倍（瓶颈从带宽转为 CPU/DB） |
