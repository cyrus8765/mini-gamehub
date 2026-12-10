#!/usr/bin/env bash
# =============================================================================
# Let's Encrypt 首次签发 + 生成 HTTPS 站点配置
#
# 用法：
#   ./deploy/init-letsencrypt.sh                 # 读 .env.production 的 DOMAIN / ACME_EMAIL
#   ./deploy/init-letsencrypt.sh -d gamehub.example.com -e me@example.com -s
#   -s  试运行（staging，不计入正式配额，先把流程跑通）
#   -d  可重复传多个域名，首域名为证书主名
#
# 原理（为什么不能直接 certbot certonly）：
#   nginx 配置里引用了 /etc/letsencrypt/live/<domain>/fullchain.pem，
#   证书不存在时 nginx 起不来 → 拿不到 ACME 校验文件 → 死锁。
#   所以先用自签「占位证书」把 nginx 拉起来，再走 webroot 签发真证书，最后 reload。
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

# ---------- 参数 ----------
STAGING=0
DOMAINS=()
EMAIL=""

while getopts ":d:e:sh" opt; do
  case "$opt" in
    d) DOMAINS+=("$OPTARG") ;;
    e) EMAIL="$OPTARG" ;;
    s) STAGING=1 ;;
    h) sed -n '2,18p' "$0"; exit 0 ;;
    :) echo "参数 -$OPTARG 缺少值"; exit 1 ;;
    *) echo "未知参数：-$OPTARG"; exit 1 ;;
  esac
done

# 从 .env.production 兜底读取
if [ ${#DOMAINS[@]} -eq 0 ]; then
  DOMAIN_FROM_ENV="$(grep -E '^DOMAIN=' .env.production 2>/dev/null | cut -d= -f2- | tr -d '"' || true)"
  [ -n "$DOMAIN_FROM_ENV" ] || { echo "❌ 没拿到域名：请用 -d 指定，或在 .env.production 里设置 DOMAIN="; exit 1; }
  DOMAINS=("$DOMAIN_FROM_ENV")
fi
if [ -z "$EMAIL" ]; then
  EMAIL="$(grep -E '^ACME_EMAIL=' .env.production 2>/dev/null | cut -d= -f2- | tr -d '"' || true)"
fi
[ -n "$EMAIL" ] || { echo "❌ 没拿到邮箱：请用 -e 指定（证书到期通知）"; exit 1; }

PRIMARY="${DOMAINS[0]}"
DOMAIN_ARGS=()
for d in "${DOMAINS[@]}"; do DOMAIN_ARGS+=(-d "$d"); done

STAGING_ARG=""
[ "$STAGING" -eq 1 ] && STAGING_ARG="--staging"

echo "==> 域名：${DOMAINS[*]}"
echo "==> 邮箱：$EMAIL"
[ "$STAGING" -eq 1 ] && echo "==> 模式：staging（仅测试）"

# ---------- 0. 前置检查 ----------
command -v docker >/dev/null || { echo "❌ 没装 docker"; exit 1; }
docker compose version >/dev/null || { echo "❌ 没装 docker compose 插件"; exit 1; }
[ -f .env.production ] || { echo "❌ 缺 .env.production"; exit 1; }

# ---------- 1. 准备目录与占位证书 ----------
echo "==> 创建目录与占位证书"
docker compose run --rm --entrypoint sh certbot -c "
set -e
mkdir -p /etc/letsencrypt/live/$PRIMARY /var/www/certbot
if [ ! -f /etc/letsencrypt/live/$PRIMARY/fullchain.pem ]; then
  apk add --no-cache openssl >/dev/null 2>&1 || true
  openssl req -x509 -nodes -newkey rsa:2048 -days 1 \
    -keyout /etc/letsencrypt/live/$PRIMARY/privkey.pem \
    -out    /etc/letsencrypt/live/$PRIMARY/fullchain.pem \
    -subj '/CN=localhost' >/dev/null 2>&1
  cp /etc/letsencrypt/live/$PRIMARY/fullchain.pem /etc/letsencrypt/live/$PRIMARY/chain.pem
  echo '占位证书已生成'
else
  echo '已存在证书，跳过占位'
fi
"

# ---------- 2. 生成 HTTPS 站点配置并起服务 ----------
echo "==> 生成 conf.d/https.conf"
if [ ! -f deploy/nginx/conf.d/https.conf ]; then
  sed "s/__DOMAIN__/$PRIMARY/g" deploy/nginx/conf.d/https.conf.example > deploy/nginx/conf.d/https.conf
  echo "已从模板生成（主域名 $PRIMARY）"
else
  echo "https.conf 已存在，保留现有配置"
fi

echo "==> 启动 app + nginx"
docker compose up -d --build app nginx

echo "==> 等待 nginx 可用"
for i in $(seq 1 30); do
  if docker compose exec -T nginx wget -q --spider http://127.0.0.1/healthz 2>/dev/null; then
    echo "nginx 就绪"
    break
  fi
  sleep 2
  [ "$i" -eq 30 ] && { echo "❌ nginx 30 次探测仍未就绪，先看 docker compose logs nginx"; exit 1; }
done

# ---------- 3. 删除占位证书，正式签发 ----------
echo "==> 删除占位证书"
docker compose run --rm --entrypoint sh certbot -c "
rm -rf /etc/letsencrypt/live/$PRIMARY /etc/letsencrypt/archive/$PRIMARY /etc/letsencrypt/renewal/$PRIMARY.conf
"

echo "==> 向 Let's Encrypt 申请证书"
docker compose run --rm --entrypoint certbot certbot certonly \
  --webroot -w /var/www/certbot \
  "${DOMAIN_ARGS[@]}" \
  --email "$EMAIL" \
  --agree-tos --no-eff-email \
  --rsa-key-size 4096 \
  $STAGING_ARG \
  --non-interactive

# ---------- 4. reload ----------
echo "==> reload nginx"
docker compose exec -T nginx nginx -t
docker compose exec -T nginx nginx -s reload

echo
echo "✅ 完成：https://$PRIMARY"
[ "$STAGING" -eq 1 ] && echo "⚠️  这是 staging 证书，浏览器会报不受信任；正式跑请去掉 -s 再执行一次（先删 https.conf 里的 staging 证书或直接重跑脚本）"
echo
echo "续期（建议加到 crontab，每周一次）："
echo "  0 3 * * 1 cd $(pwd) && docker compose run --rm --entrypoint certbot certbot renew --webroot -w /var/www/certbot --quiet && docker compose exec -T nginx nginx -s reload"
