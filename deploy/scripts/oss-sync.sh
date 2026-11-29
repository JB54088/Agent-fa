#!/usr/bin/env bash
# 把构建产物里的静态资源同步到阿里云 OSS（供 CDN/OSS 直连回源使用）
#
# 用法：
#   OSS_BUCKET=your-bucket OSS_ENDPOINT=oss-cn-beijing.aliyuncs.com ./oss-sync.sh
#
# 依赖：ossutil（首次会自动下载到 /usr/local/bin）
# 说明：只上传 dist/client/assets（文件名带 hash，可长期缓存），HTML 等仍由应用输出。
set -Eeuo pipefail
cd /

APP_DIR="${APP_DIR:-/opt/school-radar}"
ASSET_DIR="$APP_DIR/frontend/dist/client/assets"
OSS_BUCKET="${OSS_BUCKET:-}"
OSS_ENDPOINT="${OSS_ENDPOINT:-oss-cn-beijing.aliyuncs.com}"
OSS_PREFIX="${OSS_PREFIX:-assets}"
OSSUTIL="${OSSUTIL:-/usr/local/bin/ossutil}"

if [ -z "$OSS_BUCKET" ]; then
  echo "[oss-sync] 缺少 OSS_BUCKET" >&2
  exit 2
fi
if [ ! -d "$ASSET_DIR" ]; then
  echo "[oss-sync] 找不到构建产物 $ASSET_DIR（先跑 pnpm run build）" >&2
  exit 2
fi

# 首次使用自动安装 ossutil（64 位 Linux）
if [ ! -x "$OSSUTIL" ]; then
  echo "[oss-sync] 安装 ossutil ..."
  curl -fsSL -o /tmp/ossutil.zip "https://gosspublic.alicdn.com/ossutil/1.7.19/ossutil-v1.7.19-linux-amd64.zip"
  unzip -o -q /tmp/ossutil.zip -d /tmp/ossutil-dl
  install -m 755 /tmp/ossutil-dl/ossutil-v1.7.19-linux-amd64/ossutil64 "$OSSUTIL"
  rm -rf /tmp/ossutil.zip /tmp/ossutil-dl
fi

echo "[oss-sync] 上传 $(ls -1 "$ASSET_DIR" | wc -l) 个文件到 oss://$OSS_BUCKET/$OSS_PREFIX/"
"$OSSUTIL" sync "$ASSET_DIR/" "oss://$OSS_BUCKET/$OSS_PREFIX/" \
  --update \
  --meta "Cache-Control:public, max-age=2592000, immutable" \
  --jobs 4 --parallel 4 --quiet

echo "[oss-sync] 完成。示例地址："
example=$(ls -1 "$ASSET_DIR" | head -1)
echo "  https://$OSS_BUCKET.$OSS_ENDPOINT/$OSS_PREFIX/$example"
