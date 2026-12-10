#!/usr/bin/env bash
# =============================================================================
# 备份：SQLite 在线备份 + uploads 打包，保留最近 N 份
#   ./deploy/backup.sh            # 存到 ./backup/
#   KEEP=30 ./deploy/backup.sh
#
# 为什么不用 cp database.db：
#   数据库开了 WAL，直接拷主文件会丢最近未 checkpoint 的事务。
#   better-sqlite3 的 .backup() 走 SQLite 在线备份 API，能拿到一致快照。
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

KEEP="${KEEP:-14}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_DIR="backup"
mkdir -p "$OUT_DIR"

COMPOSE="docker compose"
log() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }

$COMPOSE ps --status running --services 2>/dev/null | grep -qx app || {
  echo "app 容器没在跑，无法备份"; exit 1
}

TMP_DB="/data/.backup-${STAMP}.db"

log "1/3 SQLite 在线备份"
$COMPOSE exec -T app node -e "
const Database = require('better-sqlite3');
const src = new Database(process.env.DB_FILE || '/data/database.db', { readonly: true });
src.backup('${TMP_DB}')
  .then(() => { src.close(); console.log('backup ok'); })
  .catch(e => { console.error(e); process.exit(1); });
"

log "2/3 打包 uploads/"
$COMPOSE exec -T app tar -czf - -C /data uploads > "$OUT_DIR/uploads-${STAMP}.tar.gz"

log "3/3 合并成一个归档"
$COMPOSE exec -T app cat "$TMP_DB" | gzip -9 > "$OUT_DIR/database-${STAMP}.db.gz"
$COMPOSE exec -T app rm -f "$TMP_DB"

tar -czf "$OUT_DIR/gamehub-${STAMP}.tar.gz" \
  -C "$OUT_DIR" "database-${STAMP}.db.gz" "uploads-${STAMP}.tar.gz"
rm -f "$OUT_DIR/database-${STAMP}.db.gz" "$OUT_DIR/uploads-${STAMP}.tar.gz"

SIZE="$(du -h "$OUT_DIR/gamehub-${STAMP}.tar.gz" | cut -f1)"
log "完成：$OUT_DIR/gamehub-${STAMP}.tar.gz ($SIZE)"

# 只保留最近 KEEP 份
ls -1t "$OUT_DIR"/gamehub-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r f; do
  rm -f "$f"; echo "清理旧备份 $f"
done

cat <<'TIP'

异地备份（强烈建议，服务器挂了本地备份一起没）：
  apt install -y rclone && rclone config          # 配一个 S3/OSS/OneDrive remote
  rclone copy ./backup/ remote:mini-gamehub-backup/ --include "gamehub-*.tar.gz"

恢复：
  docker compose stop app
  gunzip -c backup/database-20260101-030000.db.gz > /tmp/restore.db
  docker compose run --rm -v "$PWD/backup:/backup" --entrypoint sh app -c \
    "cp /backup/... /data/database.db && rm -f /data/database.db-wal /data/database.db-shm"
  # 或直接： docker cp /tmp/restore.db $(docker compose ps -q app):/data/database.db
  docker compose start app
TIP
