#!/usr/bin/env bash
# =============================================================================
# 一键部署 / 更新
#   ./deploy/deploy.sh            # 构建并滚动重启（默认先备份数据库）
#   ./deploy/deploy.sh --no-backup
#   ./deploy/deploy.sh --rollback # 回滚到上一个镜像
#
# 做了哪些事：
#   1. 检查 .env.production（缺文件 / JWT_SECRET 还是占位符就拒绝启动）
#   2. 把当前镜像打上 :previous 标签，便于回滚
#   3. 备份 SQLite + uploads
#   4. docker compose build → up -d → 等健康检查 → 冒烟测试
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

COMPOSE="docker compose"
# 镜像标签跟随 package.json 的 version，和 docker-compose.yml 里的 image 保持一致
APP_VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo 0.0.0)"
IMAGE="mini-gamehub:${APP_VERSION}"
PREV="mini-gamehub:previous"
DO_BACKUP=1
ROLLBACK=0

for arg in "$@"; do
  case "$arg" in
    --no-backup) DO_BACKUP=0 ;;
    --rollback)  ROLLBACK=1 ;;
    -h|--help)   sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg"; exit 1 ;;
  esac
done

log() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
err() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; }

# ---------- 回滚分支 ----------
if [ "$ROLLBACK" -eq 1 ]; then
  docker image inspect "$PREV" >/dev/null 2>&1 || { err "没有 $PREV 镜像，无法回滚"; exit 1; }
  log "回滚到 $PREV"
  docker tag "$PREV" "$IMAGE"
  $COMPOSE up -d --no-build app nginx
  $COMPOSE ps
  exit 0
fi

# ---------- 1. 前置检查 ----------
log "检查配置"
[ -f .env.production ] || { err "缺 .env.production，先 cp .env.production.example .env.production 并填写"; exit 1; }
grep -q '^JWT_SECRET=' .env.production || { err ".env.production 里没有 JWT_SECRET"; exit 1; }
if grep -qE '^JWT_SECRET=(在这里填|changeme|$)' .env.production; then
  err "JWT_SECRET 还是占位符，先生成：openssl rand -hex 48"
  exit 1
fi
docker compose version >/dev/null || { err "docker compose 插件不可用"; exit 1; }
mkdir -p data backup

# ---------- 2. 打上回滚标签 ----------
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  log "记录当前镜像为 $PREV"
  docker tag "$IMAGE" "$PREV"
fi

# ---------- 3. 备份 ----------
if [ "$DO_BACKUP" -eq 1 ] && $COMPOSE ps --status running --services 2>/dev/null | grep -qx app; then
  log "部署前备份"
  bash ./deploy/backup.sh || err "备份失败（继续部署，但请检查磁盘空间与权限）"
fi

# ---------- 4. 构建 ----------
log "构建镜像"
$COMPOSE build --pull app

# ---------- 5. 启动 ----------
log "启动服务"
$COMPOSE up -d --remove-orphans

# ---------- 6. 等健康 ----------
log "等待 app 健康"
for i in $(seq 1 40); do
  status="$($COMPOSE ps --format json app 2>/dev/null | tr -d '\n' | grep -o '"Health":"[a-z]*"' | cut -d'"' -f4 || true)"
  if [ "$status" = "healthy" ]; then log "app 健康"; break; fi
  if [ "$i" -eq 40 ]; then
    err "app 40 次探测仍未健康，日志如下："
    $COMPOSE logs --tail=80 app
    exit 1
  fi
  sleep 3
done

# ---------- 7. 冒烟测试 ----------
log "冒烟测试"
BASE="http://127.0.0.1"
body="$($COMPOSE exec -T nginx wget -qO- "$BASE/api/version" 2>/dev/null || true)"
if printf '%s' "$body" | grep -q '"version"'; then
  log "OK · $body"
else
  err "冒烟测试失败（拿不到 /api/version）"
  $COMPOSE logs --tail=100 nginx app
  exit 1
fi

$COMPOSE ps
log "完成。对外访问 http://$(grep -E '^DOMAIN=' .env.production | cut -d= -f2-)"
