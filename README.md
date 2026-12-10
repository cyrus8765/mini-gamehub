# Mini GameHub

**当前版本：v2.9.0**  
最小可运行的 HTML5 项目托管平台：上传单个 `.html`，或者把整个前端项目压成 `.zip` 上传，就能像 GitHub 一样浏览文件树、看 README、读源码、在线运行，并支持搜索、标签筛选、排行榜、关注动态，PAT + Webhook 的开放平台能力，以及“一句话生成小游戏”的 AI 创建。

- 技术栈：Node.js + Express + **socket.io**（联机大厅）+ multer + adm-zip + marked + bcryptjs + jsonwebtoken + better-sqlite3 + axios（Webhook 投递）+ @aws-sdk/client-s3（对象存储）
- 前端：原生 HTML + JS（无框架、无构建），代码高亮 highlight.js、在线编辑器 CodeMirror 5（CDN 优先，自动回退本地副本）
- 存储：元数据在 **SQLite（`database.db`）**；项目文件默认落 `uploads/`，也可切到 **S3 兼容对象存储**（`storage.js`，支持 OSS / COS / AWS S3 / MinIO），预览走 302 跳转到桶或 CDN
- 端口：3000（生产用 Docker + Nginx 反代，WebSocket 需要 Nginx 单独放行，见 [DEPLOY.md](DEPLOY.md)）

## 启动

```bash
npm install
npm start
```

打开 http://localhost:3000 。

首次启动会自动创建 `database.db` 并建表，无需手动初始化。

## 生产部署（Docker + Nginx）

一条命令拉起「Nginx + Node + SQLite 数据卷」，含 Gzip、`/play` 缓存、CSP/安全头、Let's Encrypt HTTPS。
完整步骤（买服务器 → 域名解析 → Docker → 证书 → 备份 → 排错）见 **[DEPLOY.md](DEPLOY.md)**。

```bash
cp .env.production.example .env.production
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 48)|" .env.production
vim .env.production                 # 填 DOMAIN / ACME_EMAIL

docker compose up -d --build        # 首页 http://服务器IP
./deploy/init-letsencrypt.sh        # 签证书 + 切 HTTPS
./deploy/deploy.sh                  # 以后的更新：备份 → 构建 → 滚动重启 → 冒烟
./deploy/backup.sh                  # 手动备份，默认保留 14 份
```

| 文件 | 作用 |
|---|---|
| `Dockerfile` | `node:22-alpine` 两阶段构建，builder 里编译 better-sqlite3，运行镜像不带编译工具链 |
| `docker-compose.yml` | app + nginx + certbot（tools profile），命名卷 `app-data` / `nginx-cache` / `certbot-*` |
| `deploy/nginx/nginx.conf` | worker/日志/Gzip/缓存区/upstream |
| `deploy/nginx/conf.d/default.conf` | HTTP 站点：反代、`/play` 缓存、静态缓存、CSP 与安全头 |
| `deploy/nginx/conf.d/https.conf.example` | 443 站点模板（`__DOMAIN__` 占位，脚本自动替换） |
| `deploy/nginx/conf.d/play-domain.conf.example` | 可选：`play.` 子域物理隔离 + CORS |
| `deploy/deploy.sh` / `backup.sh` / `init-letsencrypt.sh` | 部署、备份、证书三条脚本 |

数据都在 `/data`（环境变量 `DATA_DIR`）：`database.db`、`uploads/`、`.jwt-secret`。容器可随时重建，卷不丢。

### 从老的 JSON 数据迁移（可选）

```bash
node migrate.js            # 把 data.json / users.json 增量导入 SQLite（可重复执行，已存在的跳过）
node migrate.js --dry      # 只统计条数，不写库
node migrate.js --replace  # 先清空 5 张表再全量导入（首次迁移用）
```

迁移完把 `data.json` / `users.json` 删掉即可，服务运行时已完全不读它们。

## 实时联机与游戏 SDK

每个 `/play/<id>/` 页面都会自动注入联机浮窗（右下角胶囊，环境变量 `PLAY_LOBBY=0` 可关），
游戏作者什么都不用做就有人数显示 + 实时聊天；要接排行榜就引一行 SDK：

```html
<script src="/sdk/gamehub-sdk.js"></script>
<script>
  GameHub.init();                          // 自动识别 gameId 与登录态
  GameHub.submitScore(1234);               // 提交最好成绩（未登录会返回 ok:false）
  GameHub.getLeaderboard(10).then(console.log);
  GameHub.onChat(msg => console.log(msg.username, msg.text));
</script>
```

| SDK 方法 | 说明 |
|---|---|
| `GameHub.init({gameId, token})` | 可选；默认从 `window.__GAMEHUB__` 与 `localStorage.gamehub_token` 取 |
| `submitScore(score, meta?)` | 只保留每个玩家的最高分，返回 `{best, rank, improved}` |
| `getLeaderboard(limit)` | Top N（默认 10，最多 50），带 token 时附带 `me` |
| `getMyBest()` | 我的最好成绩与排名 |
| `chat(text)` / `onChat(cb)` | 实时聊天（需进入房间） |
| `onPlayers(cb)` / `getOnline()` | 在线人数与玩家列表 |
| `onLeaderboard(cb)` | 有人刷新分数时实时推送 |

| Socket 事件（服务端 → 客户端） | 说明 |
|---|---|
| `lobby:hello` | 连接成功，返回自己的用户名 |
| `lobby:state` | `{gameId, count, players[]}`，进人/退人/加入时都会推 |
| `lobby:player-join` / `lobby:player-leave` | 单个玩家进出提示 |
| `chat:message` | `{id, gameId, username, text, at}` |
| `leaderboard:update` | 该游戏前 10 名变化 |

客户端 → 服务端：`lobby:join {gameId}`、`lobby:leave`、`chat:send {text}`（都支持 ack 回调）。

### REST 接口

| 接口 | 说明 |
|---|---|
| `POST /api/sdk/score` | `{gameId, score, meta?}`，需要 JWT 或 PAT；`score` 为 0~1e12 |
| `GET /api/sdk/leaderboard/:gameId?limit=10` | 排行榜（可选 token 带 `me`） |
| `GET /api/sdk/me/:gameId` | 我的成绩，需登录 |
| `GET /api/games/:id/online` | 在线人数，无需登录（按用户名去重） |

### 安全与限制

- **连接必须带 JWT**：`io.use` 中间件校验 `handshake.auth.token`（也接受 `Authorization: Bearer`），无 token 回 `AUTH_REQUIRED`，伪造 token 回 `AUTH_INVALID`，握手阶段就断开。
- 聊天：单条 ≤300 字、控制字符清洗、**5 秒内最多 5 条**；只广播纯文本，前端渲染全部转义。
- 一个连接同时只在一个房间，切游戏自动退出旧房间；在线人数按用户名去重（仓库页 + 站内 iframe 各开一条连接不会算成两个人）。
- 排行榜：`(gameId, userId)` 唯一，只有更高分才覆盖；名次用 `score DESC, updatedAt ASC` 计算，前端展示前 10。
- **S3 模式注意**：`/play/*` 是 302 到 CDN，服务端注入不了浮窗，需要作者自己引 `/sdk/gamehub-sdk.js`（跨域时 `init({token})` 传 token）。
- 多实例部署：socket.io 默认内存适配器，多副本要用 `@socket.io/redis-adapter`，否则房间人数各算各的。

## 功能

- 注册 / 登录 / 退出（JWT + bcrypt，token 存 localStorage）
- Explore 探索：关键词搜索（项目名 + 简介）、热门标签云、排序（最新 / 最多 Star / 最多游玩）、最近 7 天 Star 增长榜（Trending 横向卡片）
- 沙箱预览：仓库页「站内试玩」用 `sandbox="allow-scripts allow-same-origin allow-forms allow-modals"` 的 iframe 跑游戏，`/play/*` 全部响应带 CSP；配置 `PLAY_ORIGIN` 可把游戏挪到独立域名做物理隔离
- PWA：`manifest.json` + `service-worker.js`，可「安装到桌面」，离线也能打开首页；手机端（<768px）文件树与编辑器改为上下排列
- 上传：`.zip` 前端项目自动解压到 `uploads/<projectId>/v<n>/`；单个 `.html` 走老逻辑
- 版本管理：每次上传带 `gameId` 就是发布新版本，仓库页可以切换任意历史版本查看代码和 README，下载也是按版本打包
- 仓库主页 `/g/:id`：文件树 + README.md 渲染（marked）+ 版本下拉 + 在线运行 / 下载源码 / 发布新版本 / 复制链接
- 代码浏览 `/g/:id/blob/<path>`：highlight.js 高亮，二进制文件给出提示
- 在线编辑：仓库页点文件直接在 CodeMirror 里改，支持保存 / 新建文件 / 删除文件（仅作者），保存后点「在线运行」自动带时间戳绕缓存
- 在线预览 `/play/:id/*`：把项目目录当静态目录，js/css/图片相对路径全部可用
- 我的游戏 `/my-games`：只列自己的项目
- 删除：登录 + 只能删自己的，目录整棵删掉，Star 和评论一起级联清理
- Star：登录后点按钮切换，卡片和仓库页都显示 Star 数，`/stars` 看我收藏的
- 用户主页 `/u/:username`：首字母头像、作品数 / Star 数 / 粉丝 / 关注、Ta 的作品与 Ta Star 过的项目，可一键关注（不能关注自己）
- 关注动态：首页「关注动态」Tab 走 `/api/feed`，按更新时间倒序显示你关注的作者的作品；卡片和仓库页的作者名都能点进主页
- 评论：登录后可发表（≤500 字），列表显示首字母头像、用户名、时间、内容，只能删自己的
- 云存储：`STORAGE_DRIVER=s3` 后 zip 不再落本地盘，解压到临时目录后逐个推对象存储（`games/<id>/v<n>/<path>`），原始 zip 存 `games/<id>/v<n>.zip`；`/play/*` 直接 302 到桶 / CDN，源码下载回流原始 zip
- AI 创建 `/ai-create`：输入一句需求（或点快捷模板：贪吃蛇 / 飞机大战 / 2048 / 打砖块 / 像素跑酷 / 记忆翻牌），后端调大模型生成 `index.html + style.css + script.js`，自动解析、落盘、建项目，完成后跳仓库页
- 开放平台：`/settings` 生成 Personal Access Token（PAT），`Authorization: token <PAT>` 即可在 curl / CI / 脚本里以你的身份上传代码；服务端只存 SHA-256 哈希，明文仅展示一次
- Webhook：仓库页「Webhook」卡片可为项目配置回调地址，收到 Star、新评论、发布新版本时异步 POST JSON（HMAC-SHA256 签名），不阻塞主请求
- API 文档：`/api-docs` 列出全部接口、鉴权方式、curl 上传示例与 Webhook 验签方法

## 页面路由

| 路径 | 说明 |
| --- | --- |
| `/` | 公共首页，卡片列表 + 上传 |
| `/auth` | 登录 / 注册 |
| `/my-games` | 我的项目 |
| `/stars` | 我的收藏（Star 过的项目） |
| `/u/:username` | 用户主页：资料 + 作品 + Star 过的项目 + 关注按钮 |
| `/settings` | 设置：账号信息 + 开发者设置（PAT 生成 / 列表 / 吊销） |
| `/api-docs` | 开放 API 文档 |
| `/ai-create` | AI 创建：描述需求 → 生成可玩项目 |
| `/g/:id` | 仓库主页（README + 文件树），`?v=2` 查看历史版本 |
| `/g/:id/blob/*?v=2` | 代码查看页（可带版本号） |
| `/play/:id` | 单文件项目：直接返回 html |
| `/play/:id/` | zip 项目：返回当前版本入口页 |
| `/play/:id/v/2/` | zip 项目：运行指定历史版本 |
| `/play/:id/<path>` | zip 项目内的任意静态文件 |

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/register` | 注册，返回 JWT |
| POST | `/api/auth/login` | 登录，返回 JWT |
| GET | `/api/version` | 返回当前版本号（读 `package.json`） |
| GET | `/api/auth/me` | 当前用户（需登录） |
| POST | `/api/upload` | 上传，字段：`name`、`description`、`cover`、`tags`、`game`（.zip/.html）；带 `gameId` 则发布新版本（仅作者） |
| GET | `/api/games?keyword=&tag=&sort=` | 项目列表（含 `starCount` / `commentCount` / `starred`）；`keyword` 模糊匹配名称与简介，`tag` 精确匹配标签，`sort` 取 `latest`/`stars`/`plays` |
| GET | `/api/trending?limit=6` | 最近 7 天 Star 增长最快的项目（附 `weekStars`），无数据时返回空数组 |
| GET | `/api/tags?limit=16` | 热门标签云，按使用次数降序 |
| GET | `/api/my-games` | 我的项目（需登录） |
| GET | `/api/my-stars` | 我 Star 过的项目（需登录） |
| POST | `/api/games/:id/star` | Star / 取消 Star 切换（需登录），返回 `starred`、`starCount` |
| GET | `/api/games/:id/comments` | 评论列表（新的在前） |
| POST | `/api/games/:id/comments` | 发表评论（需登录，`content` ≤500 字） |
| DELETE | `/api/comments/:id` | 删除评论（需登录 + 本人） |
| GET | `/api/games/:id` | 项目详情（含 versions 数组） |
| GET | `/api/games/:id/tree?v=` | 文件树（嵌套结构，默认当前版本） |
| GET | `/api/games/:id/blob?path=&v=` | 文件文本内容（超过 1MB 截断，二进制给标记） |
| GET | `/api/games/:id/readme?v=` | README 渲染后的 HTML |
| PUT | `/api/games/:id/file` | 保存文件，body：`path`、`content`（≤2MB，仅作者） |
| POST | `/api/games/:id/file` | 新建空文件，body：`path`（可带子目录，仅作者） |
| DELETE | `/api/games/:id/file` | 删除文件，body：`path`（仅作者） |
| GET | `/api/games/:id/download?v=` | 按版本重新打包下载（zip）或直接下 html |
| DELETE | `/api/games/:id` | 删除项目（需登录 + 本人，所有版本一起删） |
| GET | `/api/users/:username` | 用户资料：`user`、`stats`（games/stars/followers/following）、`isSelf`、`isFollowing`、`games`、`starredGames` |
| POST | `/api/users/:username/follow` | 关注 / 取关切换（需登录，不能关注自己），返回 `following`、`followerCount`、`followingCount` |
| GET | `/api/feed?limit=30` | 关注动态：我关注的作者的作品，按 `updatedAt` 倒序（需登录，limit 上限 100） |
| POST | `/api/tokens` | 生成 PAT，body：`name`；响应含明文 `token`（仅此一次）与 `tokenInfo` |
| GET | `/api/tokens` | 我的 Token 列表（只返回 id / name / prefix / 时间，绝不含明文或哈希） |
| DELETE | `/api/tokens/:id` | 吊销 Token（需登录 + 本人） |
| GET | `/api/games/:id/webhooks` | 该项目的 Webhook 列表（仅作者） |
| POST | `/api/games/:id/webhooks` | 新增，body：`url`、`events[]`（star/comment/version）、`secret?`（仅作者，每项目上限 5 个） |
| DELETE | `/api/webhooks/:id` | 删除 Webhook（仅本人） |
| POST | `/api/webhooks/:id/test` | 发一条 `ping` 测试推送（异步，响应只表示已入队） |
| GET | `/api/ai/status` | 模型是否配置、模型名、当前账号 24h 配额剩余 |
| POST | `/api/ai/generate` | `{prompt, name?}` 调模型生成项目，返回 `game` + `meta`（模型、耗时、tokens、文件清单） |
| GET | `/api/ai/history` | 最近 10 次生成记录（成功/失败原因） |

## 安全措施

- **Zip Slip / 目录穿越**：解压与读取都用 `safeJoin()` 校验，目标路径必须落在项目目录内，越界直接 400
- 跳过符号链接条目，避免链接指向项目外
- 过滤隐藏文件（`.env`、`.git`、`.DS_Store` 等）和 `__MACOSX`
- 解压上限：单文件 50MB、解压总量 300MB、文件数 3000（防 zip 炸弹）
- README 渲染后清掉 `<script>` / `<iframe>` / `on*=` 事件属性 / `javascript:`，避免 XSS
- 评论、用户名、简介一律用 `textContent` 写入 DOM，不拼 HTML，从根上防 XSS
- 上传、编辑、删除都要 JWT；编辑和删除文件额外校验项目 `userId`（只有作者能改）
- 文件编辑路径做双重校验：`normalizeEditPath()` 先挡 `..`、绝对路径、隐藏文件，`safeJoin()` 再确认最终绝对路径没跑出 `uploads/<id>/v<n>/`
- 在线编辑单文件上限 2MB，请求体超限返回 413 JSON（不吐 HTML 错误页）
- `/play/*` 响应头带严格 CSP（`default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:` + 各资源指令）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`
- 站内预览 iframe 强制 `sandbox`，`referrerpolicy="no-referrer"`；生产环境建议配独立播放域名（见下文 Nginx 片段），彻底切断与主站的同源关系
- PAT 只存 `SHA-256(raw)`（64 位十六进制），列表接口永远不返回明文与哈希；令牌带 `ghub_pat_` 前缀，先前缀过滤再比哈希
- PAT 不能签发新 PAT（403），避免令牌被窃后自我续命；吊销立即生效（下一个请求就 401）
- `lastUsedAt` 最多每 60 秒写一次，避免每个鉴权请求都产生写事务
- Webhook 地址默认禁止内网 / 本机 / 云元数据地址（127、10、192.168、172.16-31、169.254、::1、`.internal`），挡常见 SSRF；`maxRedirects: 0` 防 302 跳内网
- Webhook 投递全部异步（内存队列，最多 3 并发、5 秒超时），失败只记录状态不影响接口响应
- 搜索的动态 SQL 只拼 WHERE 片段，所有值都是 `?` 占位符；`ORDER BY` 用白名单映射（`latest`/`stars`/`plays`），无法注入；`LIKE` 的 `%`、`_`、`\\` 会被转义并配 `ESCAPE` 子句
- 搜索关键词与标签长度在接口层截断（60 / 24 字符），列表最多返回 200 条

## 数据结构（SQLite）

`database.db` 五张表，`uploads/` 里只放项目文件：

| 表 | 字段 | 说明 |
| --- | --- | --- |
| `users` | `id` PK, `username` UNIQUE(NOCASE), `password`, `createdAt` | `password` 存 bcrypt 哈希 |
| `games` | `id` PK, `name`, `description`, `cover`, `tags`, `type`, `userId`, `author`, `plays`, `entry`, `size`, `fileCount`, `currentVersion`, `createdAt`, `updatedAt` | `tags` 逗号分隔；`type` = `zip` / `single` |
| `game_versions` | `id` PK, `gameId` FK, `version`, `entry`, `dir`, `file`, `size`, `fileCount`, `createdAt`，`UNIQUE(gameId, version)` | `dir` 是 `uploads/` 下相对目录，`file` 是单文件项目的文件名 |
| `stars` | `userId` + `gameId` 联合主键, `createdAt` | 删项目级联清 |
| `comments` | `id` PK, `gameId` FK, `userId`, `username`, `content`, `createdAt` | 删项目级联清 |
| `follows` | `followerId` + `followingId` 联合主键, `createdAt` | 两个字段都外键到 `users(id)`，删用户级联清 |

外键全部 `ON DELETE CASCADE`，删一个项目自动清掉它的版本、Star 和评论；`journal_mode=WAL`，读写并发更稳。

## 数据访问约定

- 所有 SQL 都是 `better-sqlite3` 的 `prepare()` 预编译语句 + 命名参数，杜绝字符串拼接注入
- 列表类接口用 `GROUP BY` 一次性算出全站 star / 评论数（`viewsWithSocial()`），不做 N+1 查询
- 上传、发布新版本在事务里写 `games` + `game_versions`，不会出现“有项目没版本”的半截数据
- 游玩次数用 `UPDATE games SET plays = plays + 1` 原子累加，不再整表读改写
- 关注动态用 `games JOIN follows ON follows.followingId = games.userId` 一条 SQL 取完，不在 JS 里按作者循环查库
- 作品 / Star / 粉丝 / 关注四个计数都是 `COUNT(*)` 单查询；批量列表的版本用一次 `IN (...)` 查询捞齐

## 目录结构

```
mini-gamehub/
  server.js            # 接口 + SQLite 数据层 + 解压 + 静态托管
  migrate.js           # data.json / users.json → SQLite 迁移脚本
  database.db          # SQLite 数据库（自动创建，已 gitignore）
  .jwt-secret          # 自动生成的 JWT 密钥（不入库）
  uploads/
    <projectId>/v1/    # zip 项目某个版本的解压目录
    <projectId>/v2/    # 发布新版本就在同级再开一个目录，旧版本原样保留
    <timestamp>.html   # 单文件项目（每个版本一个文件）
  public/
    index.html         # 首页
    auth.html          # 登录注册
    my-games.html      # 我的项目
    stars.html         # 我的收藏
    user.html          # 用户主页（/u/<username>）
    game.html          # 仓库主页
    code.html          # 代码浏览
    app.js / app.css   # 公共脚本与样式
```

## 安全隔离与部署

### 1. 预览沙箱

游戏页面（`/play/*`）的每个响应都带：

```
Content-Security-Policy: default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; script-src 'self' ...; frame-ancestors 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Resource-Policy: cross-origin
```

前端嵌入时：

```html
<iframe src="/play/<id>/"
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
        referrerpolicy="no-referrer"
        allow="autoplay; fullscreen; gamepad"></iframe>
```

> ⚠️ `allow-scripts` + `allow-same-origin` 同时存在时，同源游戏脚本仍可能摸到父页面（Chrome 控制台会明确警告）。浏览器层真正的解决方案是把游戏放到**独立域名**：见下一节。若你能接受部分老游戏失效，可以把 `allow-same-origin` 去掉，隔离立即生效。

### 2. Nginx：把 /play/* 映射到独立子域名

```nginx
# ---------- 主站 ----------
server {
    listen 443 ssl http2;
    server_name gamehub.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # 主站页面允许把播放域名嵌进 iframe
    add_header Content-Security-Policy "frame-src 'self' https://play.example.com" always;
}

# ---------- 播放域名：只暴露 /play，其他一律 404 ----------
server {
    listen 443 ssl http2;
    server_name play.example.com;

    # 独立域名 = 独立 origin：游戏脚本拿不到主站 Cookie / localStorage
    add_header Content-Security-Policy "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;
    # 允许主站跨域嵌入
    add_header Cross-Origin-Resource-Policy cross-origin always;

    location / {
        proxy_pass http://127.0.0.1:3000/play/;   # 注意末尾斜杠：/  ->  /play/
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_hide_header Set-Cookie;             # 双保险：别把主站 Cookie 泄给播放域
    }

    location = /manifest.json { return 404; }
    location = /service-worker.js { return 404; }
}
```

配套改两处环境变量再启动：

```bash
PLAY_ORIGIN=https://play.example.com MAIN_ORIGIN=https://gamehub.example.com npm start
```

- `PLAY_ORIGIN` 会让 `/api/version` 返回播放域名，仓库页自动把 iframe / 新窗口地址换成绝对地址
- `MAIN_ORIGIN` 会加进 `frame-ancestors`，否则主站会被 CSP 挡住

### 3. PWA

- `manifest.json`：名称 Mini GameHub、`display: standalone`、`start_url: /`、192/512 与 maskable 图标、三个快捷方式
- `service-worker.js`：安装时预缓存外壳（HTML/CSS/JS/图标），导航请求网络优先、失败回落缓存，静态资源 stale-while-revalidate，`/api/*`、`/play/*`、`/vendor/*` 一律不缓存
- 首页注册：`navigator.serviceWorker.register('/service-worker.js', { scope: '/', updateViaCache: 'none' })`，并监听 `beforeinstallprompt` 显示「安装应用」按钮（iOS 走「添加到主屏幕」提示）
- 服务端专门托管这两个文件，MIME 正确：`/manifest.json` → `application/manifest+json`，`/service-worker.js` → `application/javascript` 且带 `Service-Worker-Allowed: /`

### 4. 移动端（< 768px）

- 仓库页 `.repo-layout` 由两列变单列：文件树在上（限高 260px 可滚动）、README 在下
- 编辑器整块占满，工具栏换行，编辑区 `.CodeMirror` 固定 320px、textarea 最小 300px，按钮两列排布
- 顶栏不再吸顶、探索区卡片收窄、搜索与排序下拉竖排、用户主页头部堆叠

## 对象存储（S3 兼容）

默认 `STORAGE_DRIVER=local`，行为和以前完全一致（走 `uploads/`）。改成 `s3` 后，所有项目文件都进桶，本地不再留副本。

### 1. 配置模板

仓库根目录有 `.env.example`，关键项：

| 变量 | 说明 |
| --- | --- |
| `STORAGE_DRIVER` | `local`（默认）/ `s3` |
| `S3_PROVIDER` | `aws` / `oss` / `cos`，配合 region 自动拼端点 |
| `S3_REGION` | 如 `us-east-1`、`oss-cn-hangzhou`、`ap-guangzhou` |
| `S3_ENDPOINT` | 自建 / MinIO 必填，如 `http://127.0.0.1:9000` |
| `S3_BUCKET` | 桶名 |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | 访问密钥（也认 `S3_ACCESS_KEY` / `S3_SECRET_KEY`） |
| `S3_FORCE_PATH_STYLE` | MinIO 设 `true`；公有云一般 `false` |
| `S3_KEY_PREFIX` | 对象前缀，默认 `games` |
| `S3_PUBLIC_BASE_URL` | 公共读桶 / CDN 域名，填了 `/play` 就 302 到它 |
| `S3_PRESIGN_EXPIRES` | 私有桶签名地址有效期，默认 3600 秒 |

```bash
# 阿里云 OSS
STORAGE_DRIVER=s3 S3_PROVIDER=oss S3_REGION=oss-cn-hangzhou \
S3_BUCKET=my-gamehub S3_ACCESS_KEY_ID=xxx S3_SECRET_ACCESS_KEY=xxx \
S3_PUBLIC_BASE_URL=https://my-gamehub.oss-cn-hangzhou.aliyuncs.com npm start

# 腾讯云 COS
STORAGE_DRIVER=s3 S3_PROVIDER=cos S3_REGION=ap-guangzhou \
S3_BUCKET=gamehub-1250000000 S3_ACCESS_KEY_ID=xxx S3_SECRET_ACCESS_KEY=xxx npm start

# AWS S3
STORAGE_DRIVER=s3 S3_REGION=ap-northeast-1 S3_BUCKET=my-gamehub \
S3_ACCESS_KEY_ID=xxx S3_SECRET_ACCESS_KEY=xxx npm start
```

### 2. 对象怎么放

```
games/<gameId>/v1/index.html
games/<gameId>/v1/style.css
games/<gameId>/v1/js/game.js
games/<gameId>/v1.zip              # 原始压缩包，下载直接回流
games/<gameId>/v2/index.html
```

- 解压后逐文件 `PutObject`，`Content-Type` 按扩展名推断（html/css/js/png/mp3/wasm…），`Cache-Control: public, max-age=300`
- 文件清单（路径 + 大小）同时写进 `game_versions.manifest`，文件树 / 源码浏览 / 在线编辑都靠它，不用 List 对象
- `game_versions.storage` 记录 `local|s3`，老数据自动当 `local` 处理，两种存储可以混存

### 3. 各路由在 s3 模式下的行为

| 路由 | 行为 |
| --- | --- |
| `POST /api/upload` | 解压到系统临时目录 → 逐个推对象 → 原始 zip 也上传 → 删临时目录；本地 `uploads/` 不留文件 |
| `GET /play/:id/*` | `HeadObject` 确认存在后 **302** 到 `S3_PUBLIC_BASE_URL/<key>`；没配公共域名则 302 到预签名地址 |
| `GET /api/games/:id/tree` | 直接读 `manifest` 还原成原来的嵌套结构，前端零改动 |
| `GET .../blob`、`/readme` | `GetObject` 取文本（blob 仍按 1MB 截断） |
| `PUT/POST/DELETE .../file` | 改对象 + 更新 `manifest` 与体积；入口 html 被删会自动换一个 |
| `GET .../download` | 有 `v<n>.zip` 直接流式回流（带 `X-Source-Object` 头）；没有就按 `manifest` 现场打包 |
| `DELETE /api/games/:id` | `ListObjectsV2` 后逐个删 `games/<id>/` 下所有对象 |
| `POST /api/ai/generate` | 生成后整批推对象存储，再删本地临时目录 |

> 注意：`/play` 的 CSP 头只作用于「302 那一跳」。真正的 HTML 由桶/CDN 返回，安全头要在桶策略或 CDN 上配；iframe 的 `sandbox` 依旧生效。不想 302、想保留同源 CSP，就别配 `S3_PUBLIC_BASE_URL` 以外的方案，或自己加一层反向代理。

### 4. 本地没有云账号怎么测

用 MinIO（推荐，行为最接近线上）：

```bash
docker run -d --name minio -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
  -v /tmp/minio-data:/data minio/minio server /data --console-address ":9001"

# 建桶并设公共读（控制台 9001 点也行）
docker exec minio mc alias set local http://127.0.0.1:9000 minioadmin minioadmin
docker exec minio mc mb local/gamehub
docker exec minio mc anonymous set download local/gamehub

STORAGE_DRIVER=s3 S3_ENDPOINT=http://127.0.0.1:9000 S3_REGION=us-east-1 \
S3_BUCKET=gamehub S3_ACCESS_KEY_ID=minioadmin S3_SECRET_ACCESS_KEY=minioadmin \
S3_FORCE_PATH_STYLE=true S3_PUBLIC_BASE_URL=http://127.0.0.1:9000/gamehub npm start
```

不装 Docker 也能测：`npm i -D s3rver` 后起一个纯 JS 的 S3 模拟服务（本轮验证就是用它的），配置同上，把桶名换成它初始化的桶即可。

### 5. 权限最小化建议

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:ListBucket"],
    "Resource": ["arn:aws:s3:::gamehub", "arn:aws:s3:::gamehub/games/*"]
  }]
}
```

桶本身建议只开 `games/*` 的公共读（或全部走 CDN + 私有桶签名），别把整个桶裸奔。

## AI 生成小游戏

### 1. 配置

```bash
# DeepSeek（默认）
LLM_API_KEY=sk-xxxxxxxx LLM_MODEL=deepseek-chat npm start

# OpenAI
LLM_API_KEY=sk-xxxxxxxx LLM_MODEL=gpt-4o-mini LLM_BASE_URL=https://api.openai.com/v1 npm start

# 任意 OpenAI 兼容网关 / 本地模型
LLM_API_KEY=anything LLM_BASE_URL=http://127.0.0.1:8000/v1 LLM_MODEL=qwen2.5-coder npm start
```

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_API_KEY` | 空 | 不配则 `/api/ai/generate` 返回 503 并提示，前端显示“未配置模型” |
| `LLM_BASE_URL` | `https://api.deepseek.com/v1` | 只填到 `/v1`，代码里拼 `/chat/completions` |
| `LLM_MODEL` | `deepseek-chat` | 模型名 |
| `LLM_TIMEOUT_MS` | `120000` | 单次请求超时（10s–300s） |
| `AI_MAX_PER_DAY` | `10` | 每账号 24 小时生成次数上限 |

并发保护：同一进程最多 2 个生成任务，满了返回 429。

### 2. 一次生成做了什么

1. 用固定 system prompt 要求模型**只返回 JSON**：`{name, description, tags, files:[{path, content}]}`，并约束“原生 JS、无 CDN、无 TODO、canvas 自适应、键鼠触屏都能玩”。
2. 优先带 `response_format: {type:'json_object'}`；网关不认这个参数（400）时自动去掉重试一次。
3. 解析（四层兜底，见下）→ 校验文件（路径、扩展名、单文件 200KB、总量 800KB、最多 20 个）→ 缺 `index.html` 时把唯一 html 改名或补一个。
4. 写盘到 `uploads/<新id>/v1/`，`insertGame()` 建记录（`type: zip`），并触发 `version` Webhook。
5. 记一条 `ai_generations`（prompt / model / tokens / 耗时 / 成功与否），用于配额与“最近生成”。

### 3. 解析为什么这么啰嗦

大模型返回的代码几乎不会老实给纯 JSON，实际遇到过的形态：

| 形态 | 处理 |
| --- | --- |
| 前后带解释文字 | `extractJsonObject()` 扫括号配平（跳过字符串内的括号与转义）抠出对象 |
| ` ```json … ``` ` 围栏 | `stripCodeFence()` 剥掉围栏再解析 |
| 尾逗号、中文引号、`//` 注释 | `repairJson()` 修一遍（保留 `http://` 里的冒号斜杠） |
| 干脆只给三段代码块 ` ```html / ```css / ```js ` | `salvagFromFences()` 按语言标记拼成 index.html / style.css / script.js |
| 单个对象 `{html, css, js}` | `normalizeFilesInput()` 兼容 |
| 完全不是代码 | 返回 502「无法解析模型返回的代码」 |

实测四种返回（纯 JSON / 围栏 JSON + 尾逗号 + 中文引号 / 三段代码块 / 纯文字）分别命中前四条路径。

## 开放平台

### 1. Personal Access Token（PAT）

```bash
# 生成（需要网页登录态，PAT 本身不能签发 PAT）
curl -X POST http://localhost:3000/api/tokens \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"name":"本地 CI"}'
# → { "ok": true, "token": "ghub_pat_xxx…", "notice": "只显示这一次…" }

# 用 PAT 调接口 / 发版
curl -H "Authorization: token $GAMEHUB_TOKEN" http://localhost:3000/api/auth/me
curl -X POST http://localhost:3000/api/upload \
  -H "Authorization: token $GAMEHUB_TOKEN" \
  -F "gameId=<项目ID>" -F "game=@./dist.zip"
```

令牌表结构：

| 字段 | 说明 |
| --- | --- |
| `id` | `tk_` + 16 位十六进制 |
| `userId` | 外键 → `users(id)`，级联删除 |
| `name` | 用途备注（≤40 字） |
| `tokenHash` | `SHA-256(raw)`，唯一索引；**不存明文** |
| `prefix` | 前 15 位，仅用于列表里辨识 |
| `createdAt` / `lastUsedAt` | ISO 时间，后者按 60 秒节流更新 |

> 为什么不用 bcrypt：PAT 是 32 字节随机串（不是人选的弱密码），SHA-256 足够且能在每个请求上零成本校验；用户密码仍然走 bcrypt 10 轮。

### 2. Webhook

仓库页「Webhook · 仓库设置」卡片（仅作者可见）可添加回调，事件：`star` / `comment` / `version`。

表结构 `webhooks`：`id`、`userId`（作者）、`gameId`（→ games，级联删除）、`url`、`secret`、`events`（逗号串）、`active`、`lastStatus`、`lastAt`、`createdAt`。

请求头：

```
X-GameHub-Event: star | comment | version | ping
X-GameHub-Delivery: dlv_xxxxxxxxxxxxxxxx
X-GameHub-Signature-256: sha256=<hex>      # 配了 secret 才有
```

请求体：

```json
{
  "event": "comment",
  "deliveryId": "dlv_9f3c1a2b7d4e5f60",
  "sentAt": "2026-12-11T08:00:00.000Z",
  "repo": { "id": "…", "name": "我的小游戏", "url": "/g/…", "currentVersion": 3 },
  "actor": { "id": "u_…", "username": "alice" },
  "data": { "comment": { "id": "c_…", "username": "alice", "content": "…" }, "total": 7 }
}
```

验签：`sha256=` + `HMAC-SHA256(secret, 原始请求体)` 的小写十六进制。

投递策略：内存队列 + `setImmediate`，最多 3 并发、5 秒超时、不跟随重定向、失败不重试（`lastStatus` 记录 `HTTP 200` 或 `ERR ETIMEDOUT` 之类）。事件在写库成功之后触发，接口响应不等投递结果。

本地联调（回调指向 `localhost`）需要放开内网限制：

```bash
WEBHOOK_ALLOW_PRIVATE=1 npm start
```

其他相关环境变量：

- `PUBLIC_BASE_URL`：填了之后 Webhook 里的 `repo.url` 会变成绝对地址（默认是相对路径 `/g/<id>`）
- `DB_FILE`：仅 `migrate.js` 使用

## 已知取舍

- SQLite 单文件、WAL 模式，单机几千并发读没问题；写是串行的但 `better-sqlite3` 是同步 API，单进程内不会互相覆盖
- 备份就是拷 `database.db`（含 `-wal` / `-shm` 时建议先停服务，或用 `sqlite3 database.db ".backup backup.db"`）
- 在线预览是同源静态托管，项目里的脚本能跑在本站域下；要更严格隔离需要独立域名或 sandbox iframe
- 老数据（只有 `file` 字段的单 html 记录）自动识别为 `type: single`，无需迁移；没有 `versions` 的老记录会被自动补成 v1
- 版本目录不清理，历史版本会一直占磁盘，需要的话手动删 `uploads/<id>/v<n>` 并删掉对应 `game_versions` 行
- 上传的 zip 原件不留存，下载时按当前/指定版本目录重新打包

## 版本历史

- **v2.9.0**：实时联机与游戏 SDK——引入 `socket.io`（`/socket.io` 路径、客户端由服务端托管），`io.use` 强制 JWT 鉴权（无 token/伪造 token 直接拒绝握手），按 `game:<id>` 分房间广播进出人、聊天（≤300 字、5 秒 5 条限流）与实时榜单；新增 `scores` 表（`(gameId,userId)` 唯一、只涨不跌）与 `POST /api/sdk/score`、`GET /api/sdk/leaderboard/:gameId`、`GET /api/sdk/me/:gameId`、`GET /api/games/:id/online`；`/play` 入口 HTML 自动注入联机浮窗（Shadow DOM 隔离、`PLAY_LOBBY=0` 可关）；仓库页新增「联机大厅 + 云排行榜」侧栏；新增 `public/sdk/gamehub-sdk.js`（排行榜/聊天/在线人数，socket 按需加载）、`public/sdk/play-lobby.js`、`public/sdk/demo-clicker.html` 示例游戏；Nginx 增加 `/socket.io/` 独立 location（`Connection "upgrade"`、关闭缓冲、3600s 读超时），`proxy_params` 去掉写死的 `proxy_buffering on` 以便覆盖
- **v2.8.0**：生产部署——新增 `Dockerfile`（node:22-alpine 两阶段构建：builder 装 python3/make/g++ 编译 better-sqlite3，runtime 只留 node_modules，非 root 运行 + tini + HEALTHCHECK）、`docker-compose.yml`（app + nginx + certbot，命名卷 `app-data`/`nginx-cache`/`certbot-conf`）、`deploy/nginx/` 全套配置（Gzip、`/play` 代理缓存 10 分钟且 `?_t=` 绕过、`/icons`/`/vendor` 长缓存、`app.css`/`app.js` no-cache、`service-worker.js` no-store、主站 CSP + HSTS + nosniff、可选 `play.` 子域物理隔离与 CORS）、`deploy/deploy.sh`（备份→构建→健康等待→冒烟→回滚）、`deploy/backup.sh`（SQLite 在线备份 API + uploads 打包 + 保留 N 份）、`deploy/init-letsencrypt.sh`（占位证书破解「证书不存在 nginx 起不来」死锁 → webroot 签发 → reload）；服务端新增 `DATA_DIR`（默认仍是项目根，容器里为 `/data`）与 `TRUST_PROXY`（默认信任一跳反代）；新增 `DEPLOY.md` 全流程手册与 `.env.production.example`
- **v2.7.0**：对象存储——新增 `storage.js`（S3 兼容驱动，支持 OSS/COS/AWS S3/MinIO），`STORAGE_DRIVER=s3` 时 zip 解压到临时目录后逐对象推送（`games/<id>/v<n>/<path>`），原始 zip 存 `v<n>.zip`；`/play/*` 改为 HeadObject 校验后 302 到桶/CDN（私有桶走预签名）；树/源码/README/在线编辑/下载/删除/AI 生成全部接对象存储；新增 `game_versions.storage|manifest|zipKey` 与 `games.storage` 增量迁移、`.env.example` 配置模板、仓库页「☁ 云端存储」徽标；本地模式行为不变
- **v2.6.0**：AI 生成小游戏——`POST /api/ai/generate` 调 OpenAI 兼容接口（DeepSeek 默认）生成 `index.html/style.css/script.js`，四层 JSON 解析兜底（剥围栏 / 括号配平 / 修尾逗号与中文引号 / 代码块拼装），自动落盘建项目并触发 Webhook；新增 `/ai-create` 页面（快捷模板、进度条 Loading、3 秒自动跳仓库、最近生成记录）、`ai_generations` 表与 24h 配额、`/api/ai/status`、`/api/ai/history`；service worker 版本号同步到 v2.6.0，并把 css/js 改为网络优先（之前缓存优先会让发版后的老用户持续吃到旧样式）；首页 tabs 旁新增「✨ AI 生成游戏」入口
- **v2.5.0**：开放平台——新增 `user_tokens`（PAT 只存 SHA-256 哈希、明文仅展示一次、60 秒节流更新 `lastUsedAt`）与 `webhooks` 表；鉴权中间件同时支持 `Authorization: Bearer <JWT>` 与 `Authorization: token <PAT>`，PAT 可直接走 `/api/upload` 发版；Star / 评论 / 发版事件触发异步 Webhook（内存队列 3 并发、5 秒超时、`X-GameHub-Signature-256` HMAC 签名、内网地址与重定向防护）；新增 `/settings` 开发者设置页、仓库页 Webhook 卡片与 `/api-docs` 文档页
- **v2.4.0**：安全与 PWA——`/play/*` 全量 CSP + 安全响应头，仓库页新增「站内试玩」沙箱 iframe（sandbox + no-referrer），支持 `PLAY_ORIGIN` 独立播放域名（附 Nginx 配置）；新增 `manifest.json`、`service-worker.js`（外壳预缓存 + 离线首页 + 安装提示），服务端按正确 MIME 托管；移动端 <768px 文件树/编辑器改为上下排列
- **v2.3.0**：Explore 探索——`/api/games` 支持 `keyword` / `tag` / `sort`（名称与简介 LIKE 匹配、标签精确匹配、按 Star 或游玩数排序，动态 SQL 全参数绑定）；新增 `/api/trending`（7 天 Star 增长榜）与 `/api/tags`（标签云）；首页加搜索框（500ms 防抖）、标签云、排序菜单与 Trending 横向卡片
- **v2.2.0**：用户主页与关注体系——新增 `follows` 表、`/api/users/:username`（作品 / Star / 粉丝 / 关注四类计数，JOIN 查询）、`/api/users/:username/follow` 关注切换、`/api/feed` 关注动态；新增 `/u/:username` 页面，首页加「关注动态」Tab，卡片与仓库页作者名可点进主页
- **v2.1.0**：数据层从 `data.json` / `users.json` 全量迁移到 SQLite（better-sqlite3），users / games / game_versions / stars / comments 五张表、外键级联、WAL；所有读写改用 prepared statement；新增 `migrate.js` 一键导入老数据；接口返回结构保持不变，前端零改动
- **v2.0.0**：在线代码编辑（CodeMirror 5，保存 / 新建 / 删除文件，仅作者，防目录穿越，预览自动绕缓存）；Star 与评论；`/api/version`
- **v1.4.0**：仓库版本管理（`versions` 数组、`uploads/<id>/v<n>/`、版本切换、按版本打包下载、`?update=<id>` 发新版本）
- **v1.3.0**：GitHub 式项目托管（ZIP 多文件、文件树、README 渲染、代码高亮、静态在线预览、Zip Slip 防护）
- **v1.2.0**：最小账号系统（bcrypt + JWT，上传/删除校验作者）
- **v1.1.0**：作品页 `/g/:id`、游玩计数、封面与标签
- **v1.0.0**：单 HTML 上传、列表、在线玩、删除

版本号规则：功能级改动 +1 minor，破坏性变更才升 major；每次推送同步更新 `package.json` 和这里。
