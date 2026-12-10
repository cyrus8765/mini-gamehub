# Mini GameHub

**当前版本：v2.0.0**  
最小可运行的 HTML5 项目托管平台：上传单个 `.html`，或者把整个前端项目压成 `.zip` 上传，就能像 GitHub 一样浏览文件树、看 README、读源码、在线运行。

- 技术栈：Node.js + Express + multer + adm-zip + marked + bcryptjs + jsonwebtoken
- 前端：原生 HTML + JS（无框架、无构建），代码高亮 highlight.js、在线编辑器 CodeMirror 5（CDN 优先，自动回退本地副本）
- 存储：元数据 `data.json` / `users.json`，项目文件在 `uploads/`，不上数据库
- 端口：3000

## 启动

```bash
npm install
npm start
```

打开 http://localhost:3000 。

## 功能

- 注册 / 登录 / 退出（JWT + bcrypt，token 存 localStorage）
- 上传：`.zip` 前端项目自动解压到 `uploads/<projectId>/v<n>/`；单个 `.html` 走老逻辑
- 版本管理：每次上传带 `gameId` 就是发布新版本，仓库页可以切换任意历史版本查看代码和 README，下载也是按版本打包
- 仓库主页 `/g/:id`：文件树 + README.md 渲染（marked）+ 版本下拉 + 在线运行 / 下载源码 / 发布新版本 / 复制链接
- 代码浏览 `/g/:id/blob/<path>`：highlight.js 高亮，二进制文件给出提示
- 在线编辑：仓库页点文件直接在 CodeMirror 里改，支持保存 / 新建文件 / 删除文件（仅作者），保存后点「在线运行」自动带时间戳绕缓存
- 在线预览 `/play/:id/*`：把项目目录当静态目录，js/css/图片相对路径全部可用
- 我的游戏 `/my-games`：只列自己的项目
- 删除：登录 + 只能删自己的，目录整棵删掉，Star 和评论一起级联清理
- Star：登录后点按钮切换，卡片和仓库页都显示 Star 数，`/stars` 看我收藏的
- 评论：登录后可发表（≤500 字），列表显示首字母头像、用户名、时间、内容，只能删自己的

## 页面路由

| 路径 | 说明 |
| --- | --- |
| `/` | 公共首页，卡片列表 + 上传 |
| `/auth` | 登录 / 注册 |
| `/my-games` | 我的项目 |
| `/stars` | 我的收藏（Star 过的项目） |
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
| GET | `/api/games` | 项目列表（含 `starCount` / `commentCount` / 已登录时的 `starred`） |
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

## 数据结构

`data.json` 是一个对象，三个集合分开存：

```json
{
  "games": [{ "id": "...", "name": "...", "versions": [] }],
  "stars": [{ "userId": "u_x", "gameId": "g_y" }],
  "comments": [
    { "id": "c_x", "gameId": "g_y", "userId": "u_x", "username": "alice", "content": "…", "createdAt": "…" }
  ]
}
```

老版本 `data.json` 是纯数组，第一次写入时会自动升级成上面的结构，不用手动迁移。

## 目录结构

```
mini-gamehub/
  server.js            # 接口 + 解压 + 静态托管
  data.json            # 项目元数据 + stars + comments
  users.json           # 用户（bcrypt 哈希）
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
    game.html          # 仓库主页
    code.html          # 代码浏览
    app.js / app.css   # 公共脚本与样式
    stars.html         # 我的收藏
```

## 已知取舍

- `data.json` 同步读写，单机够用，多人并发写没加锁（每次写前重读一次，降低互相覆盖的概率，但撑不住高并发）
- 在线预览是同源静态托管，项目里的脚本能跑在本站域下；要更严格隔离需要独立域名或 sandbox iframe
- 老数据（只有 `file` 字段的单 html 记录）自动识别为 `type: single`，无需迁移；没有 `versions` 的老记录会被自动补成 v1
- 版本目录不清理，历史版本会一直占磁盘，需要的话手动删 `uploads/<id>/v<n>` 并从 `data.json` 去掉对应项
- 上传的 zip 原件不留存，下载时按当前/指定版本目录重新打包

## 版本历史

- **v2.0.0**：在线代码编辑（CodeMirror 5，保存 / 新建 / 删除文件，仅作者，防目录穿越，预览自动绕缓存）；Star 与评论；`/api/version`
- **v1.4.0**：仓库版本管理（`versions` 数组、`uploads/<id>/v<n>/`、版本切换、按版本打包下载、`?update=<id>` 发新版本）
- **v1.3.0**：GitHub 式项目托管（ZIP 多文件、文件树、README 渲染、代码高亮、静态在线预览、Zip Slip 防护）
- **v1.2.0**：最小账号系统（bcrypt + JWT，上传/删除校验作者）
- **v1.1.0**：作品页 `/g/:id`、游玩计数、封面与标签
- **v1.0.0**：单 HTML 上传、列表、在线玩、删除

版本号规则：功能级改动 +1 minor，破坏性变更才升 major；每次推送同步更新 `package.json` 和这里。
