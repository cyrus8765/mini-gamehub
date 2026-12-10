# Mini GameHub 生产部署手册（v2.8.0）

从一台空服务器到 `https://你的域名` 跑起来的完整流程。全部命令可以直接复制。
目标架构：

```
                    ┌──────────────── 云服务器（Ubuntu 22.04）────────────────┐
  用户 ── 443 ──►   │  nginx:1.27-alpine                                    │
                    │    · TLS 终结 / Gzip / 静态与 /play 缓存               │
                    │    · 安全头：CSP、HSTS、nosniff、Referrer-Policy       │
                    │         │ proxy_pass http://app:3000                  │
                    │         ▼                                             │
                    │  app（node:22-alpine，非 root 用户）                   │
                    │    · Express + better-sqlite3                         │
                    │         │ /data（命名卷 app-data）                      │
                    │         ▼                                             │
                    │    database.db + -wal/-shm · uploads/ · .jwt-secret    │
                    └───────────────────────────────────────────────────────┘
```

---

## 0. 服务器规格与安全组

| 项 | 建议 |
|---|---|
| 系统 | Ubuntu 22.04 LTS x86_64 |
| 配置 | 2 vCPU / 2 GB 内存 / 40 GB SSD（个人项目够用；日活上千再上 4 GB） |
| 带宽 | 3–5 Mbps 起步；游戏页走 Nginx 缓存后回源很少 |
| 安全组/防火墙 | 放行 **22、80、443**，其余全关（3000 端口不对外） |

> better-sqlite3 需要 glibc 或 musl 下现场编译，最好选 x86_64；ARM 也能跑（builder 阶段会自己编译）。
> 内存 1 GB 的机器构建镜像时可能 OOM，临时加 swap 或先在本地构建好镜像推到镜像仓库。

---

## 1. 域名解析

在域名服务商控制台加两条 A 记录，指向服务器公网 IP：

| 类型 | 主机记录 | 值 | TTL |
|---|---|---|---|
| A | `@` | `1.2.3.4` | 600 |
| A | `www` | `1.2.3.4` | 600 |

验证（本地执行，返回你的 IP 即可）：

```bash
dig +short gamehub.example.com
```

> 解析没生效前不要申请证书，Let's Encrypt 校验会失败（每日失败次数有限制）。
> 国内服务器绑域名需要备案，香港/海外服务器不用。

---

## 2. 初始化服务器

```bash
# 2.1 登录（把 root 换成你的账号）
ssh root@1.2.3.4

# 2.2 建一个日常用户（不建议一直用 root）
adduser deploy
usermod -aG sudo deploy

# 2.3 基础安全：防火墙 + 自动安全更新
apt update && apt upgrade -y
apt install -y ufw fail2ban git curl ca-certificates
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp
ufw --force enable
systemctl enable --now fail2ban

# 2.4 装 Docker（官方脚本，含 compose 插件）
curl -fsSL https://get.docker.com | sh
usermod -aG docker deploy

# 2.5 换到 deploy 用户继续（组权限需要重新登录才生效）
su - deploy
docker --version            # Docker version 27.x
docker compose version      # Docker Compose version v2.x
```

可选：Docker 日志与数据目录放到数据盘，编辑 `/etc/docker/daemon.json`

```json
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "3" },
  "data-root": "/var/lib/docker"
}
```

改完 `sudo systemctl restart docker`。

---

## 3. 拉代码与配置

```bash
sudo mkdir -p /srv && sudo chown deploy:deploy /srv
cd /srv
git clone https://github.com/cyrus8765/mini-gamehub.git
cd mini-gamehub

# 浏览器上传的脚本没有可执行位，先补上（也可以用 bash deploy/xxx.sh 直接跑）
chmod +x deploy/*.sh

# 3.1 生产环境变量
cp .env.production.example .env.production
chmod 600 .env.production

# 3.2 生成 JWT 密钥并写进去（不设置的话每次重建容器都会换密钥，所有人掉登录）
JWT=$(openssl rand -hex 48)
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$JWT|" .env.production

# 3.3 填域名和证书邮箱
sed -i "s|^DOMAIN=.*|DOMAIN=gamehub.example.com|" .env.production
sed -i "s|^ACME_EMAIL=.*|ACME_EMAIL=you@example.com|" .env.production

grep -E '^(JWT_SECRET|DOMAIN|ACME_EMAIL)=' .env.production | sed 's/=.*/=<已设置>/'
```

想让游戏跑在独立域名（更硬的 XSS 隔离，推荐）：

```bash
# .env.production
MAIN_ORIGIN=https://gamehub.example.com
PLAY_ORIGIN=https://play.gamehub.example.com
```

再按 `deploy/nginx/conf.d/play-domain.conf.example` 顶部注释操作（多一条 DNS + 证书 + 一个 server 块）。

---

## 4. 首次启动（先跑 HTTP）

```bash
cd /srv/mini-gamehub

# 4.1 构建 + 启动（首次会编译 better-sqlite3，约 1–3 分钟）
docker compose build app
docker compose up -d

# 4.2 看状态与日志
docker compose ps
docker compose logs -f --tail=50 app
# 期望看到：
#   Mini GameHub v2.8.0 已启动: http://localhost:3000
#   [data] /data（database.db / uploads/）
#   [storage] local · uploads/

# 4.3 容器内自检
docker compose exec app curl -s http://127.0.0.1:3000/api/version
```

浏览器打开 `http://你的域名` 应该能看到首页。此时还没 HTTPS。

**冒烟测试（在服务器上执行）**

```bash
curl -s -o /dev/null -w 'healthz %{http_code}\n' http://127.0.0.1/healthz
curl -s http://127.0.0.1/api/version
curl -s -D- -o /dev/null http://127.0.0.1/ | grep -Ei 'content-security|x-frame|referrer'
curl -s -D- -o /dev/null -H 'Accept-Encoding: gzip' http://127.0.0.1/app.css | grep -i content-encoding
```

期望：`healthz 200`、版本号 `2.8.0`、CSP 与安全头都在、`Content-Encoding: gzip`。

---

## 5. 配置 HTTPS（Let's Encrypt）

一条命令搞定：脚本会自动做「占位证书 → 拉起 nginx → webroot 签发 → reload」。

```bash
cd /srv/mini-gamehub

# 5.1 先试运行（staging，不占正式配额，用来确认流程通）
./deploy/init-letsencrypt.sh -s

# 5.2 正式签发（域名和邮箱默认从 .env.production 读）
./deploy/init-letsencrypt.sh

# 也可以显式指定（支持多域名，首个为主名）
./deploy/init-letsencrypt.sh -d gamehub.example.com -d www.gamehub.example.com -e you@example.com
```

脚本做的事（手动等价流程）：

1. 用自签证书 `CN=localhost` 占位，让 nginx 能启动（否则配置里引用的证书不存在 → nginx 起不来 → 拿不到校验文件 → 死锁）；
2. `sed s/__DOMAIN__/你的域名/ https.conf.example > conf.d/https.conf`；
3. `docker compose up -d app nginx`；
4. 删占位证书，`certbot certonly --webroot -w /var/www/certbot`；
5. `nginx -t && nginx -s reload`。

**自动续期**（证书 90 天有效，提前续）：

```bash
crontab -e
# 每周一 03:00 尝试续期，续期成功后 reload
0 3 * * 1 cd /srv/mini-gamehub && docker compose run --rm --entrypoint certbot certbot renew --webroot -w /var/www/certbot --quiet && docker compose exec -T nginx nginx -s reload >> /var/log/certbot.log 2>&1
```

验证：

```bash
curl -I https://gamehub.example.com
curl -sI https://gamehub.example.com | grep -i strict-transport-security
docker compose run --rm --entrypoint certbot certbot certificates
```

浏览器开 `https://你的域名`，地址栏出现锁 → 完成。

---

## 6. 日常运维

```bash
# 发新版本（先备份 → 构建 → 滚动重启 → 冒烟）
git pull && ./deploy/deploy.sh

# 跳过备份
./deploy/deploy.sh --no-backup

# 出问题回滚到上一个镜像
./deploy/deploy.sh --rollback

# 备份（SQLite 在线快照 + uploads 打包，默认保留 14 份）
bash deploy/backup.sh
KEEP=30 bash deploy/backup.sh

# 日志
docker compose logs -f --tail=100 app
docker compose logs -f --tail=100 nginx
docker compose exec nginx tail -f /var/log/nginx/access.log

# 进容器看数据
docker compose exec app ls -lh /data
docker compose exec app node -e "const d=require('better-sqlite3')('/data/database.db');console.log(d.prepare('select count(*) c from games').get())"

# 重启 / 停止（down 不加 -v，数据卷保留）
docker compose restart app
docker compose down
```

**异地备份**（服务器挂了本地备份一起没，强烈建议）：

```bash
sudo apt install -y rclone
rclone config                       # 配一个 S3/OSS/OneDrive remote
# 每天 04:00 备份并同步
0 4 * * * cd /srv/mini-gamehub && ./deploy/backup.sh && rclone copy ./backup/ remote:mini-gamehub-backup/ --include 'gamehub-*.tar.gz'
```

**恢复**

```bash
cd /srv/mini-gamehub
docker compose stop app
gunzip -c backup/database-20260101-030000.db.gz > /tmp/restore.db
docker compose run --rm -v /tmp:/restore --entrypoint sh app -c \
  "cp /restore/restore.db /data/database.db && rm -f /data/database.db-wal /data/database.db-shm && chown node:node /data/database.db"
docker compose start app
```

---

## 7. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 502 Bad Gateway | app 没起来 / 还在健康检查 | `docker compose logs app`；确认日志里有 `已启动`；`docker compose ps` 看 health |
| 504 且出现在 AI 生成 | 大模型超过 180s | 调大 `snippets/proxy_params.conf` 的 `proxy_read_timeout`，或降 `LLM_TIMEOUT_MS` |
| 413 Request Entity Too Large | 包超过 64MB | 改 `nginx.conf` 的 `client_max_body_size`，同时注意应用侧 50MB 限制 |
| 上传后 500，日志 `SQLITE_CANTOPEN` | 卷权限不对 | `docker compose exec -u root app chown -R node:node /data` |
| `database is locked` | 同时跑了两个 app 容器 | 只保留一个：`docker compose up -d --scale app=1`，别手动起第二个 |
| 发版后样式没变 | 浏览器/Service Worker 缓存 | 已经是 `no-cache` + SW 网络优先；仍异常就强刷，或 DevTools → Application → Service Workers → Unregister |
| 聊天一直发不出去 / 30 秒后掉线 | Nginx 没放行 WebSocket 升级 | 确认 `location /socket.io/` 里有 `proxy_set_header Connection "upgrade"`、`proxy_buffering off`；`curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" http://域名/socket.io/?EIO=4\&transport=websocket` 应返回 101 |
| 联机提示 `AUTH_REQUIRED` / `AUTH_INVALID` | 没登录或 token 过期 | 重新登录；独立播放域名时游戏内 `GameHub.init({token})` 显式传 token |
| 多台服务器人数互不相通 | socket.io 默认内存适配器 | 加 `@socket.io/redis-adapter` + Redis，或先用 Nginx `ip_hash` 把同一用户固定到一台 |
| 证书签发失败 | 域名没解析 / 80 被墙 | `curl -I http://域名/.well-known/acme-challenge/test`（先放个测试文件）；确认安全组放行 80 |
| `nginx: [emerg] host not found in upstream "app"` | app 容器没在同一网络 | `docker compose ps` 确认 app 在跑，别用 `docker run` 单独起 app |
| 构建时 better-sqlite3 报 `NODE_MODULE_VERSION` | 宿主机 Node 版本与镜像不一致 | 一律在容器里跑，别用宿主机 node 连接容器里的 node_modules |

---

## 8. 镜像与配置说明

### 为什么用 `node:22-alpine` 而不是 `node:18-alpine`

`better-sqlite3@13` 的 `package.json` 写着 `"engines": { "node": ">=22" }`。用 Node 18 会在 `npm ci` 阶段 `EBADENGINE`，硬装上去运行时报 `NODE_MODULE_VERSION` 不匹配。Node 22 是 LTS（2027-04 EOL），所以基线选 22。真要 18，需要把 better-sqlite3 降到 11.x，属于另一次改造。

### 镜像体积是怎么压下来的

| 手段 | 效果 |
|---|---|
| 两阶段构建（deps → runtime） | python3 / make / g++ 只存在于中间层，不进最终镜像 |
| 先 `COPY package*.json` 再 `COPY` 源码 | 改代码不会触发重装依赖，构建命中缓存 |
| `npm ci --omit=dev` | 不带 devDependencies |
| `npm cache clean --force` + 删 `/root/.npm` | 少几十 MB |
| `.dockerignore` 排除 `.git`、`node_modules`、`database.db`、`uploads`、`backup` | 上下文从数百 MB 降到几 MB，避免把本地数据打进镜像 |
| alpine 基础镜像 + 不装多余包 | 运行层只有 node、tini、curl |

查看实际体积：

```bash
docker images mini-gamehub
docker history mini-gamehub:2.8.0 --human
```

### 关键路径与数据

| 路径 | 内容 | 是否持久化 |
|---|---|---|
| `/data/database.db`（+ `-wal` / `-shm`） | 全部结构化数据 | 是，命名卷 `app-data` |
| `/data/uploads/` | 本地存储模式下的项目文件 | 是 |
| `/data/.jwt-secret` | 未设置 `JWT_SECRET` 时自动生成的密钥 | 是（生产建议直接用环境变量） |
| `/app/public/` | 前端静态文件（含 `/sdk/` 游戏 SDK） | 否，随镜像 |
| WebSocket `/socket.io/` | 联机大厅长连接（不进 `/data`，无需持久化） | 否 |
| `/var/cache/nginx/` | 代理缓存（`/play`、静态资源） | 是，命名卷 `nginx-cache` |
| `/etc/letsencrypt/` | 证书 | 是，命名卷 `certbot-conf` |

### 配置了哪些安全头

- 全站：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: strict-origin-when-cross-origin`、`Permissions-Policy`、`server_tokens off`
- HTTPS：额外 `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- 主站页面：`Content-Security-Policy`（`default-src 'self'`，允许内联脚本样式，`frame-src` 放行播放域名）
- `/play/*`：**CSP 由 Node 下发**，Nginx 不再追加（两个 CSP 头会取交集，容易把游戏打挂）。这条路径同时带 `frame-ancestors`，只允许本站/指定主站嵌入。

### 缓存策略

| 路径 | 策略 |
|---|---|
| `/play/*` | Nginx 缓存 10 分钟（200/302），`?_t=` 时间戳绕过；浏览器 5 分钟 |
| `/icons/*`、`/vendor/*` | 7 天 ~ 30 天（内容基本不变） |
| `/app.css`、`/app.js` | `no-cache`，发版立即生效 |
| `/service-worker.js` | `no-store`，否则 PWA 永远拿到旧外壳 |
| `/manifest.json` | 1 小时 |
| `/socket.io/` | 不缓存 + 关闭缓冲，`Connection "upgrade"`，读超时 3600s（否则聊天收不到、连接 40 秒就断） |
| `/api/*` | 不缓存 |
| HTML 页面 | 不缓存（登录态相关） |

---

## 9. 上线验收清单

```text
[ ] dig 域名解析到服务器 IP
[ ] ufw 只开 22/80/443
[ ] .env.production 里 JWT_SECRET 是 96 位随机串，权限 600
[ ] docker compose ps：app = healthy，nginx = healthy
[ ] http 能打开首页，HTTP 自动 301 到 HTTPS
[ ] https 证书有效（浏览器锁 + certbot certificates 显示 90 天）
[ ] HSTS 头存在
[ ] /api/version 返回 2.8.0
[ ] 注册账号 → 上传 zip → /play 能玩 → Star → 评论 全通
[ ] /play 响应只有一条 CSP（浏览器 DevTools → Network → Headers 确认）
[ ] gzip：/app.css 响应带 Content-Encoding: gzip
[ ] /play 第二次请求 X-Cache-Status: HIT
[ ] 备份脚本能跑通，产物在 ./backup/，并已 rclone 到远端
[ ] crontab 里有证书续期 + 每日备份
```
