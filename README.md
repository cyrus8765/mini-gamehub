# Mini GameHub

最小可运行的 HTML5 小游戏发布平台：上传一个 `.html` 游戏，就能生成作品页、在线试玩、拿 iframe 代码嵌到任何地方。

- 技术栈：Node.js + Express + multer，前端原生 HTML + JS
- 存储：游戏文件放 `uploads/`，元数据放 `data.json`（无数据库）
- 端口：3000

## 启动

```bash
npm install
npm start
```

打开 http://localhost:3000 。

## 功能

- 上传游戏（可选填作者、简介、封面图 URL、标签）
- 卡片式作品列表：封面、名称、作者、游玩次数
- 作品页 `/g/:id`：简介、标签、游玩次数、开始游戏、复制链接、iframe 嵌入代码
- 在线玩 `/play/:id`：纯游戏页无外壳，每次访问 `plays +1` 并写回 `data.json`
- 删除游戏：记录与文件一起删除

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/upload` | 上传游戏，multipart 字段：`name`、`author`、`description`、`cover`、`tags`、`game` |
| GET | `/api/games` | 返回游戏列表 |
| GET | `/api/games/:id` | 返回单个游戏详情 |
| GET | `/g/:id` | 作品页（`public/game.html`） |
| GET | `/play/:id` | 返回游戏 html（游玩次数 +1） |
| DELETE | `/api/games/:id` | 删除游戏记录与对应文件 |
| GET | `/` | 首页（`public/index.html`） |

## 数据格式

```json
{
  "id": "mxhlikcywgb21b",
  "name": "红石电梯试验场",
  "description": "一两句话介绍玩法",
  "cover": "https://example.com/cover.jpg",
  "plays": 2,
  "author": "阿阳",
  "tags": ["红石", "机械"],
  "file": "1796909490319.html",
  "size": 235,
  "createdAt": "2026-12-10T13:31:30.322Z"
}
```

旧记录缺少新字段时会自动补默认值（`author` 为“匿名”、`plays` 为 0、`tags` 为空），无需迁移。

## 目录结构

```
mini-gamehub/
  server.js          # 服务端：接口 + 上传 + 游玩计数
  data.json          # 游戏元数据（无数据库）
  uploads/           # 上传的游戏文件（时间戳.html）
  public/index.html  # 首页：上传表单 + 卡片列表
  public/game.html   # 作品页：详情、开始游戏、嵌入代码
  package.json
```

## 已知取舍

- `data.json` 同步读写，单机够用，多人并发写没有加锁；
- 单文件上限 10MB，只接受 `.html`；
- `plays` 在每次 `GET /play/:id` 时写盘，iframe 内嵌加载也算一次；
- `cover` 只支持外链 URL，没做图片上传；
- 无鉴权：能访问到服务的人都能上传和删除。
