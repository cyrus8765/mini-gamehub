# Mini GameHub

最小可运行的 HTML5 小游戏发布平台。上传一个 `.html` 游戏文件，即可在浏览器里在线试玩，列表里随时删除。

- 技术栈：Node.js + Express + multer，前端原生 HTML + JS
- 存储：游戏文件放 `uploads/`，元数据放 `data.json`（无数据库）
- 端口：3000

## 启动

```bash
npm install
npm start
```

打开 http://localhost:3000 。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/upload` | 上传游戏，multipart 字段：`name`（游戏名）、`game`（.html 文件） |
| GET | `/api/games` | 返回游戏列表 |
| DELETE | `/api/games/:id` | 删除游戏记录与对应文件 |
| GET | `/play/:id` | 返回对应游戏 html，直接在线运行 |
| GET | `/` | 返回 `public/index.html` |

## 目录结构

```
mini-gamehub/
  server.js          # 服务端：接口 + 静态文件 + 文件上传
  data.json          # 游戏元数据
  uploads/           # 上传的游戏文件（时间戳.html）
  public/index.html  # 前端单页
  package.json
```

## 已知取舍

- `data.json` 用同步读写，单机够用，没有并发保护；
- 单文件上限 10MB，只接受 `.html`；
- 游戏在独立标签页打开，未做 iframe 沙箱隔离；
- 无鉴权：任何人访问到服务都能上传和删除。
