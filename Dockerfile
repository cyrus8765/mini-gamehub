# syntax=docker/dockerfile:1.6
# ---------------------------------------------------------------------------
# Mini GameHub 生产镜像
#
# 为什么不是 node:18-alpine：
#   本项目用 better-sqlite3 13.x，它的 package.json 里写着 "engines": { "node": ">=22" }，
#   在 Node 18 上装会直接 EBADENGINE，硬装上去运行时报 NODE_MODULE_VERSION 不匹配。
#   这里用 node:22-alpine（LTS，2027 年才 EOL）。要换版本改这个 ARG 即可。
#
# 为什么分两段：
#   better-sqlite3 是原生模块，alpine(musl) 上不一定有预编译包，需要 python3/make/g++
#   现场编译。这些工具只留在 builder 阶段，运行镜像里一个都不带。
# ---------------------------------------------------------------------------
ARG NODE_VERSION=22-alpine

# ---------- 阶段 1：装依赖（含原生模块编译） ----------
FROM node:${NODE_VERSION} AS deps
WORKDIR /app

# libc6-compat 让部分 glibc 预编译产物也能跑；python3/make/g++ 给 node-gyp 用
RUN apk add --no-cache --virtual .build-deps \
      python3 make g++ \
      libc6-compat

# 只拷依赖清单，命中 Docker 层缓存：代码改动不会触发重新装依赖
COPY package.json package-lock.json ./

# 生产依赖 + 清缓存，减小体积
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/*

# ---------- 阶段 2：运行镜像 ----------
FROM node:${NODE_VERSION} AS runtime

# tini 处理 PID 1 信号（docker stop 能优雅退出）；curl 只给 HEALTHCHECK 用
RUN apk add --no-cache tini curl

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    NPM_CONFIG_UPDATE_NOTIFIER=false

WORKDIR /app

# 依赖直接从 deps 阶段拷，不带任何构建工具
COPY --from=deps /app/node_modules ./node_modules

# 只拷运行必需文件（其余靠 .dockerignore 挡掉）
COPY package.json package-lock.json ./
COPY server.js storage.js migrate.js ./
COPY public ./public

# 数据目录：SQLite + uploads + .jwt-secret 都在这里，compose 里挂命名卷
RUN mkdir -p /data/uploads/_tmp \
 && chown -R node:node /data /app

USER node

EXPOSE 3000
VOLUME ["/data"]

# 容器内自检：/api/version 是纯内存接口，不碰磁盘
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/version >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
