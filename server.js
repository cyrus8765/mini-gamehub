const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { marked } = require('marked');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const objectStorage = require('./storage');
const http = require('http');
const { Server: SocketServer } = require('socket.io');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
// 版本号统一从 package.json 读，升级时只改一处
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch (e) {
    return '0.0.0';
  }
})();
// 数据目录：容器部署时用 DATA_DIR=/data 把 SQLite、上传文件、JWT 密钥都放进挂载卷
const DATA_DIR = path.resolve(process.env.DATA_DIR || ROOT);
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const TMP_DIR = path.join(UPLOAD_DIR, '_tmp');
const SECRET_FILE = path.join(DATA_DIR, '.jwt-secret');

const TOKEN_TTL = '7d';
const BCRYPT_ROUNDS = 10;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 上传包最大 50MB
const MAX_UNZIP_BYTES = 300 * 1024 * 1024; // 单次解压总量上限
const MAX_UNZIP_FILES = 3000;
const MAX_BLOB_BYTES = 1024 * 1024;
const JUNK_NAMES = new Set(['__MACOSX', '.DS_Store', 'Thumbs.db', 'desktop.ini']);

// ---------- 沙箱 / PWA 相关 ----------
// 把游戏挪到独立域名（如 https://play.example.com）后，这里填它，前端会自动用绝对地址嵌入
const PLAY_ORIGIN = String(process.env.PLAY_ORIGIN || '').replace(/\/+$/, '');
// 主站地址：独立播放域名时，允许主站把 /play 页面放进 iframe
const MAIN_ORIGIN = String(process.env.MAIN_ORIGIN || '').replace(/\/+$/, '');

// 游戏预览的 CSP：允许内联样式/脚本、eval、data:、blob:，游戏可以加载自己的资源
const PLAY_CSP = [
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  // 默认 default-src 会连带约束 frame-ancestors，这里显式放开：只允许本站 / 指定主站嵌入
  "frame-ancestors 'self'" + (MAIN_ORIGIN ? ' ' + MAIN_ORIGIN : '')
].join('; ');

// ---------- 目录与文件初始化 ----------
for (const dir of [DATA_DIR, UPLOAD_DIR, TMP_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// ---------- JWT 密钥 ----------
function loadJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  try {
    const saved = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (saved) return saved;
  } catch (e) {
    /* 首次运行 */
  }
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(SECRET_FILE, secret, 'utf8');
  console.log('[auth] 已生成新的 JWT 密钥文件 .jwt-secret');
  return secret;
}
const JWT_SECRET = loadJwtSecret();

function safeJoin(root, relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(root, clean);
  const rootResolved = path.resolve(root);
  if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
    throw Object.assign(new Error('非法路径'), { status: 400 });
  }
  return target;
}

function isJunkPath(relPath) {
  const parts = String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);
  return parts.some((p) => JUNK_NAMES.has(p) || p.startsWith('.'));
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

// ---------- 数据结构 ----------
// version: { version, dir?, file?, entry, size, fileCount, createdAt }
function normalizeVersion(v) {
  let manifest = v.manifest || '';
  if (Array.isArray(manifest)) manifest = JSON.stringify(manifest);
  return {
    version: Number(v.version) || 1,
    dir: String(v.dir || ''), // local：相对 uploads/ 的目录；s3：对象前缀 games/<id>/v<n>
    file: String(v.file || ''), // 单文件版本：local 文件名 / s3 对象 key
    entry: String(v.entry || ''),
    size: Number(v.size) || 0,
    fileCount: Number(v.fileCount) || 0,
    createdAt: v.createdAt || '',
    storage: String(v.storage || 'local'), // 'local' | 's3'
    manifest: String(manifest || ''), // s3：JSON 数组 [{path,size}]
    zipKey: String(v.zipKey || '') // s3：原始压缩包 key
  };
}

function normalizeProject(g) {
  const plays = Number(g.plays);
  let tags = [];
  if (Array.isArray(g.tags)) tags = g.tags.filter(Boolean).map(String);

  const looksZip = g.type === 'zip' || (g.isZip === true && !!g.dir);
  const type = looksZip ? 'zip' : 'single';

  // 老数据没有 versions，按当前状态补一个 v1
  let versions = Array.isArray(g.versions)
    ? g.versions.map(normalizeVersion)
    : [];

  if (!versions.length) {
    if (type === 'zip') {
      versions = [
        normalizeVersion({
          version: 1,
          dir: String(g.dir || g.id || ''),
          entry: g.entry || '',
          size: g.size,
          fileCount: g.fileCount,
          createdAt: g.createdAt
        })
      ];
    } else {
      versions = [
        normalizeVersion({
          version: 1,
          file: g.file || '',
          entry: '',
          size: g.size,
          fileCount: 1,
          createdAt: g.createdAt
        })
      ];
    }
  }

  versions.sort((a, b) => a.version - b.version);
  const maxVersion = versions[versions.length - 1].version;
  const currentVersion = Number(g.currentVersion) || maxVersion;
  const current =
    versions.find((v) => v.version === currentVersion) ||
    versions[versions.length - 1];

  return {
    id: String(g.id || ''),
    storage: String(g.storage || (versions[0] && versions[0].storage) || 'local'),
    type,
    isZip: type === 'zip',
    name: g.name || '未命名项目',
    description: g.description || '',
    cover: g.cover || '',
    plays: Number.isFinite(plays) && plays > 0 ? Math.floor(plays) : 0,
    author: g.author || '匿名',
    userId: String(g.userId || ''),
    tags,
    versions,
    currentVersion: current.version,
    entry: current.entry || '',
    size: current.size || Number(g.size) || 0,
    fileCount: current.fileCount || Number(g.fileCount) || 0,
    createdAt: g.createdAt || '',
    updatedAt: g.updatedAt || (current && current.createdAt) || g.createdAt || ''
  };
}

// ==================== SQLite 数据层 ====================
// 所有结构化数据都落在 database.db；uploads/ 里只放项目文件本体。
const Database = require('better-sqlite3');
const DB_FILE = process.env.DB_FILE
  ? path.resolve(process.env.DB_FILE)
  : path.join(DATA_DIR, 'database.db');
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL'); // 读写并发更友好
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id        TEXT PRIMARY KEY,
  username  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password  TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS games (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  cover          TEXT NOT NULL DEFAULT '',
  tags           TEXT NOT NULL DEFAULT '',
  type           TEXT NOT NULL DEFAULT 'single',
  userId         TEXT NOT NULL DEFAULT '',
  author         TEXT NOT NULL DEFAULT '匿名',
  plays          INTEGER NOT NULL DEFAULT 0,
  entry          TEXT NOT NULL DEFAULT '',
  size           INTEGER NOT NULL DEFAULT 0,
  fileCount      INTEGER NOT NULL DEFAULT 0,
  currentVersion INTEGER NOT NULL DEFAULT 1,
  createdAt      TEXT NOT NULL,
  updatedAt      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS game_versions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  gameId    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  version   INTEGER NOT NULL,
  entry     TEXT NOT NULL DEFAULT '',
  dir       TEXT NOT NULL DEFAULT '',
  file      TEXT NOT NULL DEFAULT '',
  size      INTEGER NOT NULL DEFAULT 0,
  fileCount INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  UNIQUE (gameId, version)
);

CREATE TABLE IF NOT EXISTS stars (
  userId    TEXT NOT NULL,
  gameId    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  createdAt TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (userId, gameId)
);

CREATE TABLE IF NOT EXISTS comments (
  id        TEXT PRIMARY KEY,
  gameId    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  userId    TEXT NOT NULL,
  username  TEXT NOT NULL,
  content   TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_versions_game ON game_versions(gameId);
CREATE INDEX IF NOT EXISTS idx_stars_game ON stars(gameId);
CREATE INDEX IF NOT EXISTS idx_comments_game ON comments(gameId, createdAt);
CREATE INDEX IF NOT EXISTS idx_games_user ON games(userId);

CREATE TABLE IF NOT EXISTS follows (
  followerId  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followingId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  createdAt   TEXT NOT NULL,
  PRIMARY KEY (followerId, followingId)
);

CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(followingId);

-- 个人访问令牌（只存 SHA-256 哈希，明文只在创建时返回一次）
CREATE TABLE IF NOT EXISTS user_tokens (
  id         TEXT PRIMARY KEY,
  userId     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  tokenHash  TEXT NOT NULL UNIQUE,
  prefix     TEXT NOT NULL DEFAULT '',
  createdAt  TEXT NOT NULL,
  lastUsedAt TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_tokens_user ON user_tokens(userId);

-- 仓库级 Webhook
CREATE TABLE IF NOT EXISTS webhooks (
  id        TEXT PRIMARY KEY,
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gameId    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  url       TEXT NOT NULL,
  secret    TEXT NOT NULL DEFAULT '',
  events    TEXT NOT NULL DEFAULT 'star,comment,version',
  active    INTEGER NOT NULL DEFAULT 1,
  lastStatus TEXT NOT NULL DEFAULT '',
  lastAt    TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhooks_game ON webhooks(gameId);

-- AI 生成记录（也用于每日配额统计）
CREATE TABLE IF NOT EXISTS ai_generations (
  id        TEXT PRIMARY KEY,
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gameId    TEXT NOT NULL DEFAULT '',
  prompt    TEXT NOT NULL,
  model     TEXT NOT NULL DEFAULT '',
  tokens    INTEGER NOT NULL DEFAULT 0,
  ms        INTEGER NOT NULL DEFAULT 0,
  ok        INTEGER NOT NULL DEFAULT 1,
  error     TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_user_time ON ai_generations(userId, createdAt);

-- 云排行榜：每个玩家在每个游戏里只保留自己的最高分（(gameId,userId) 唯一）
CREATE TABLE IF NOT EXISTS scores (
  id        TEXT PRIMARY KEY,
  gameId    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username  TEXT NOT NULL DEFAULT '',
  score     INTEGER NOT NULL DEFAULT 0,
  meta      TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_scores_user_game ON scores(gameId, userId);
CREATE INDEX IF NOT EXISTS idx_scores_board ON scores(gameId, score DESC, updatedAt ASC);
`);

// ---------- 增量迁移：对象存储相关字段 ----------
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    console.log(`[db] 迁移：${table}.${column} 已添加`);
  }
}

ensureColumn('game_versions', 'storage', "storage TEXT NOT NULL DEFAULT 'local'");
ensureColumn('game_versions', 'manifest', "manifest TEXT NOT NULL DEFAULT ''");
ensureColumn('game_versions', 'zipKey', "zipKey TEXT NOT NULL DEFAULT ''");
ensureColumn('games', 'storage', "storage TEXT NOT NULL DEFAULT 'local'");

// ---------- 行 → 对象 ----------
function normalizeComment(c) {
  return {
    id: String(c.id || ''),
    gameId: String(c.gameId || ''),
    userId: String(c.userId || ''),
    username: String(c.username || '匿名'),
    content: String(c.content || ''),
    createdAt: c.createdAt || ''
  };
}

function versionFromRow(r) {
  return normalizeVersion({
    version: r.version,
    dir: r.dir,
    file: r.file,
    entry: r.entry,
    size: r.size,
    fileCount: r.fileCount,
    createdAt: r.createdAt,
    storage: r.storage,
    manifest: r.manifest,
    zipKey: r.zipKey
  });
}

function gameFromRow(row, versionRows) {
  return normalizeProject({
    id: row.id,
    type: row.type,
    isZip: row.type === 'zip',
    name: row.name,
    description: row.description,
    cover: row.cover,
    tags: row.tags ? String(row.tags).split(',').filter(Boolean) : [],
    userId: row.userId,
    author: row.author,
    plays: row.plays,
    entry: row.entry,
    size: row.size,
    fileCount: row.fileCount,
    currentVersion: row.currentVersion,
    versions: versionRows.map(versionFromRow),
    storage: row.storage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });
}

// 批量行 → 项目对象：版本用一条 IN 查询捞齐，绝不按项目循环查库
function rowsToGames(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const versionRows = db
    .prepare(
      `SELECT * FROM game_versions WHERE gameId IN (${placeholders}) ORDER BY version ASC`
    )
    .all(...ids);

  const byGame = new Map();
  for (const v of versionRows) {
    if (!byGame.has(v.gameId)) byGame.set(v.gameId, []);
    byGame.get(v.gameId).push(v);
  }
  return rows.map((row) => gameFromRow(row, byGame.get(row.id) || []));
}

// ---------- 预编译语句 ----------
const stmtGameById = db.prepare('SELECT * FROM games WHERE id = ?');
const stmtAllGames = db.prepare('SELECT * FROM games ORDER BY createdAt DESC, rowid DESC');
const stmtGamesByUser = db.prepare(
  'SELECT * FROM games WHERE userId = ? ORDER BY createdAt DESC, rowid DESC'
);
const stmtVersionsByGame = db.prepare(
  'SELECT * FROM game_versions WHERE gameId = ? ORDER BY version ASC'
);
const stmtInsertGame = db.prepare(`
  INSERT INTO games (id, name, description, cover, tags, type, userId, author, plays,
                     entry, size, fileCount, currentVersion, storage, createdAt, updatedAt)
  VALUES (@id, @name, @description, @cover, @tags, @type, @userId, @author, @plays,
          @entry, @size, @fileCount, @currentVersion, @storage, @createdAt, @updatedAt)
`);
const stmtUpdateGame = db.prepare(`
  UPDATE games SET name = @name, description = @description, cover = @cover, tags = @tags,
                   userId = @userId, author = @author, plays = @plays, entry = @entry,
                   size = @size, fileCount = @fileCount, currentVersion = @currentVersion,
                   storage = @storage, updatedAt = @updatedAt
  WHERE id = @id
`);
const stmtDeleteGame = db.prepare('DELETE FROM games WHERE id = ?');
const stmtBumpPlays = db.prepare('UPDATE games SET plays = plays + 1 WHERE id = ?');
const stmtInsertVersion = db.prepare(`
  INSERT INTO game_versions (gameId, version, entry, dir, file, size, fileCount,
                            storage, manifest, zipKey, createdAt)
  VALUES (@gameId, @version, @entry, @dir, @file, @size, @fileCount,
          @storage, @manifest, @zipKey, @createdAt)
  ON CONFLICT (gameId, version) DO UPDATE SET
    entry = excluded.entry, dir = excluded.dir, file = excluded.file,
    size = excluded.size, fileCount = excluded.fileCount,
    storage = excluded.storage, manifest = excluded.manifest, zipKey = excluded.zipKey
`);

const stmtStarCount = db.prepare('SELECT COUNT(*) AS c FROM stars WHERE gameId = ?');
const stmtStarHas = db.prepare('SELECT 1 AS x FROM stars WHERE userId = ? AND gameId = ?');
const stmtStarAdd = db.prepare(
  'INSERT OR IGNORE INTO stars (userId, gameId, createdAt) VALUES (?, ?, ?)'
);
const stmtStarRemove = db.prepare('DELETE FROM stars WHERE userId = ? AND gameId = ?');
const stmtStarCountsAll = db.prepare(
  'SELECT gameId, COUNT(*) AS c FROM stars GROUP BY gameId'
);
const stmtStarsByUser = db.prepare(
  `SELECT g.* FROM stars s JOIN games g ON g.id = s.gameId
   WHERE s.userId = ? ORDER BY s.createdAt DESC, g.createdAt DESC`
);

const stmtCommentCount = db.prepare('SELECT COUNT(*) AS c FROM comments WHERE gameId = ?');
const stmtCommentCountsAll = db.prepare(
  'SELECT gameId, COUNT(*) AS c FROM comments GROUP BY gameId'
);
const stmtCommentsByGame = db.prepare(
  'SELECT * FROM comments WHERE gameId = ? ORDER BY createdAt DESC, rowid DESC'
);
const stmtCommentById = db.prepare('SELECT * FROM comments WHERE id = ?');
const stmtInsertComment = db.prepare(`
  INSERT INTO comments (id, gameId, userId, username, content, createdAt)
  VALUES (@id, @gameId, @userId, @username, @content, @createdAt)
`);
const stmtDeleteComment = db.prepare('DELETE FROM comments WHERE id = ?');

const stmtGameCountByUser = db.prepare(
  'SELECT COUNT(*) AS c FROM games WHERE userId = ?'
);
const stmtStarCountByUser = db.prepare(
  'SELECT COUNT(*) AS c FROM stars WHERE userId = ?'
);
const stmtFollowerCount = db.prepare(
  'SELECT COUNT(*) AS c FROM follows WHERE followingId = ?'
);
const stmtFollowingCount = db.prepare(
  'SELECT COUNT(*) AS c FROM follows WHERE followerId = ?'
);
const stmtHasFollow = db.prepare(
  'SELECT 1 AS x FROM follows WHERE followerId = ? AND followingId = ?'
);
const stmtAddFollow = db.prepare(
  'INSERT OR IGNORE INTO follows (followerId, followingId, createdAt) VALUES (?, ?, ?)'
);
const stmtRemoveFollow = db.prepare(
  'DELETE FROM follows WHERE followerId = ? AND followingId = ?'
);
// 时间线：JOIN follows 一次捞完，只保留关注对象的作品
const stmtFeedGames = db.prepare(`
  SELECT g.* FROM games g
  JOIN follows f ON f.followingId = g.userId
  WHERE f.followerId = ?
  ORDER BY g.updatedAt DESC, g.rowid DESC
  LIMIT ?
`);

const stmtUserByName = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE');
const stmtUserById = db.prepare('SELECT * FROM users WHERE id = ?');
const stmtInsertUser = db.prepare(`
  INSERT INTO users (id, username, password, createdAt) VALUES (@id, @username, @password, @createdAt)
`);

// ---------- 游戏 ----------
function getGame(id) {
  const row = stmtGameById.get(String(id || ''));
  if (!row) return null;
  return gameFromRow(row, stmtVersionsByGame.all(row.id));
}

function listGames() {
  return rowsToGames(stmtAllGames.all());
}

function listGamesByUser(userId) {
  return rowsToGames(stmtGamesByUser.all(String(userId || '')));
}

function listGamesStarredBy(userId) {
  return rowsToGames(stmtStarsByUser.all(String(userId || '')));
}

// ---------- 搜索 / 筛选 / 排序 ----------
// 排序只允许白名单表达式，用户输入永远走参数绑定
const SORTS = {
  latest: 'g.createdAt DESC, g.rowid DESC',
  stars: 'starCount DESC, g.createdAt DESC, g.rowid DESC',
  plays: 'g.plays DESC, g.createdAt DESC, g.rowid DESC'
};

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

// 动态拼装 WHERE / ORDER BY，值全部走占位符
function searchGames(options) {
  const opts = options || {};
  const keyword = String(opts.keyword || '').trim();
  const tag = String(opts.tag || '').trim();
  const sortKey = SORTS[opts.sort] ? opts.sort : 'latest';

  const where = [];
  const params = [];

  if (keyword) {
    const like = '%' + escapeLike(keyword) + '%';
    where.push(
      "(g.name LIKE ? ESCAPE '\\' OR g.description LIKE ? ESCAPE '\\')"
    );
    params.push(like, like);
  }
  if (tag) {
    // tags 存成逗号分隔串，用 ,x,y, 包一层做精确标签匹配
    where.push("instr(',' || g.tags || ',', ?) > 0");
    params.push(',' + tag + ',');
  }

  const sql =
    'SELECT g.*, (SELECT COUNT(*) FROM stars s WHERE s.gameId = g.id) AS starCount ' +
    'FROM games g ' +
    (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY ' + SORTS[sortKey] +
    ' LIMIT 200';

  return rowsToGames(db.prepare(sql).all(...params));
}

// 最近 7 天 Star 增长最快
const stmtTrending = db.prepare(`
  SELECT g.*, (SELECT COUNT(*) FROM stars s2 WHERE s2.gameId = g.id) AS starCount,
         COUNT(s.gameId) AS weekStars
  FROM stars s
  JOIN games g ON g.id = s.gameId
  WHERE s.createdAt >= ?
  GROUP BY g.id
  ORDER BY weekStars DESC, g.createdAt DESC
  LIMIT ?
`);

function listTrendingGames(days, limit) {
  const since = new Date(Date.now() - (Number(days) || 7) * 24 * 3600 * 1000).toISOString();
  const rows = stmtTrending.all(since, Number(limit) || 6);
  const weekStars = new Map(rows.map((r) => [r.id, r.weekStars]));
  return { games: rowsToGames(rows), weekStars };
}

// 标签云：一次取全部标签串，在内存里聚合（不按项目循环查库）
function topTags(limit) {
  const rows = db.prepare("SELECT tags FROM games WHERE tags <> ''").all();
  const counter = new Map();
  for (const row of rows) {
    for (const t of String(row.tags).split(',')) {
      const key = t.trim();
      if (!key) continue;
      counter.set(key, (counter.get(key) || 0) + 1);
    }
  }
  return Array.from(counter.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, Number(limit) || 16);
}

// 关注时间线：只取我关注的作者发的项目
function listFeedGames(userId, limit) {
  return rowsToGames(stmtFeedGames.all(String(userId || ''), Number(limit) || 50));
}

function gameRowParams(project) {
  return {
    id: project.id,
    name: project.name,
    description: project.description || '',
    cover: project.cover || '',
    tags: (project.tags || []).join(','),
    type: project.type,
    userId: project.userId || '',
    author: project.author || '匿名',
    plays: project.plays || 0,
    entry: project.entry || '',
    size: project.size || 0,
    fileCount: project.fileCount || 0,
    currentVersion: project.currentVersion || 1,
    storage: project.storage || 'local',
    createdAt: project.createdAt || new Date().toISOString(),
    updatedAt: project.updatedAt || new Date().toISOString()
  };
}

const insertGameTx = db.transaction((project) => {
  stmtInsertGame.run(gameRowParams(project));
  project.versions.forEach((v) => saveVersion(project.id, v));
});

const saveGameTx = db.transaction((project) => {
  const exists = stmtGameById.get(project.id);
  if (exists) stmtUpdateGame.run(gameRowParams(project));
  else stmtInsertGame.run(gameRowParams(project));
  project.versions.forEach((v) => saveVersion(project.id, v));
});

function saveGame(project) {
  saveGameTx(project);
}

function insertGame(project) {
  insertGameTx(project);
}

function saveVersion(gameId, version) {
  stmtInsertVersion.run({
    gameId,
    version: version.version,
    entry: version.entry || '',
    dir: version.dir || '',
    file: version.file || '',
    size: version.size || 0,
    fileCount: version.fileCount || 0,
    storage: version.storage || 'local',
    manifest: version.manifest || '',
    zipKey: version.zipKey || '',
    createdAt: version.createdAt || new Date().toISOString()
  });
}

function deleteGame(gameId) {
  // game_versions / stars / comments 靠外键 ON DELETE CASCADE 一起清掉
  return stmtDeleteGame.run(String(gameId || ''));
}

function bumpPlays(gameId) {
  stmtBumpPlays.run(String(gameId || ''));
}

// ---------- Star ----------
function starCount(gameId) {
  return stmtStarCount.get(String(gameId || '')).c;
}
function hasStar(userId, gameId) {
  return !!stmtStarHas.get(String(userId || ''), String(gameId || ''));
}
function toggleStar(userId, gameId) {
  if (hasStar(userId, gameId)) {
    stmtStarRemove.run(String(userId), String(gameId));
    return { starred: false, starCount: starCount(gameId) };
  }
  stmtStarAdd.run(String(userId), String(gameId), new Date().toISOString());
  return { starred: true, starCount: starCount(gameId) };
}
function starCountMap() {
  const map = new Map();
  stmtStarCountsAll.all().forEach((r) => map.set(r.gameId, r.c));
  return map;
}

// ---------- 评论 ----------
function commentCount(gameId) {
  return stmtCommentCount.get(String(gameId || '')).c;
}
function commentCountMap() {
  const map = new Map();
  stmtCommentCountsAll.all().forEach((r) => map.set(r.gameId, r.c));
  return map;
}
function listComments(gameId) {
  return stmtCommentsByGame.all(String(gameId || '')).map(normalizeComment);
}
function getComment(id) {
  const row = stmtCommentById.get(String(id || ''));
  return row ? normalizeComment(row) : null;
}
function insertComment(comment) {
  stmtInsertComment.run(comment);
}
function removeComment(id) {
  return stmtDeleteComment.run(String(id || ''));
}

// ---------- 用户 ----------
function findUserByName(username) {
  const row = stmtUserByName.get(String(username || '').trim());
  return row
    ? { id: row.id, username: row.username, passwordHash: row.password, createdAt: row.createdAt }
    : null;
}
function findUserById(id) {
  const row = stmtUserById.get(String(id || ''));
  return row
    ? { id: row.id, username: row.username, passwordHash: row.password, createdAt: row.createdAt }
    : null;
}
function insertUser(user) {
  stmtInsertUser.run({
    id: user.id,
    username: user.username,
    password: user.passwordHash,
    createdAt: user.createdAt
  });
}
function publicUser(u) {
  return { id: u.id, username: u.username, createdAt: u.createdAt };
}

// ==================== 个人访问令牌（PAT） ====================
// 令牌只以 SHA-256 哈希入库，明文仅在创建响应里出现一次
const TOKEN_PREFIX = 'ghub_pat_';
const MAX_TOKENS_PER_USER = 20;

const stmtTokenInsert = db.prepare(`
  INSERT INTO user_tokens (id, userId, name, tokenHash, prefix, createdAt, lastUsedAt)
  VALUES (@id, @userId, @name, @tokenHash, @prefix, @createdAt, '')
`);
const stmtTokenByHash = db.prepare('SELECT * FROM user_tokens WHERE tokenHash = ?');
const stmtTokensByUser = db.prepare(
  'SELECT * FROM user_tokens WHERE userId = ? ORDER BY createdAt DESC'
);
const stmtTokenById = db.prepare('SELECT * FROM user_tokens WHERE id = ?');
const stmtTokenDelete = db.prepare('DELETE FROM user_tokens WHERE id = ? AND userId = ?');
const stmtTokenTouch = db.prepare('UPDATE user_tokens SET lastUsedAt = ? WHERE id = ?');
const stmtTokenCount = db.prepare('SELECT COUNT(*) AS c FROM user_tokens WHERE userId = ?');

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function createToken(userId, name) {
  if (stmtTokenCount.get(String(userId)).c >= MAX_TOKENS_PER_USER) {
    const err = new Error(`最多只能创建 ${MAX_TOKENS_PER_USER} 个 Token，请先吊销旧的`);
    err.status = 400;
    throw err;
  }
  const raw = TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
  const row = {
    id: 'tk_' + crypto.randomBytes(8).toString('hex'),
    userId: String(userId),
    name: String(name || '未命名 Token').slice(0, 40),
    tokenHash: hashToken(raw),
    prefix: raw.slice(0, TOKEN_PREFIX.length + 6),
    createdAt: new Date().toISOString()
  };
  stmtTokenInsert.run(row);
  return { raw, row: tokenView(row) };
}

function tokenView(row) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt || ''
  };
}

function listTokens(userId) {
  return stmtTokensByUser.all(String(userId)).map(tokenView);
}

function revokeToken(userId, id) {
  return stmtTokenDelete.run(String(id || ''), String(userId)).changes > 0;
}

function findTokenByRaw(raw) {
  if (!String(raw).startsWith(TOKEN_PREFIX)) return null;
  return stmtTokenByHash.get(hashToken(raw)) || null;
}

function touchToken(id) {
  stmtTokenTouch.run(new Date().toISOString(), id);
}

// ==================== Webhook ====================
const axios = require('axios');
const WEBHOOK_TIMEOUT = 5000;
const WEBHOOK_MAX_PER_GAME = 5;
// 出于 SSRF 考虑默认禁止内网地址；本地联调可设 WEBHOOK_ALLOW_PRIVATE=1
const WEBHOOK_ALLOW_PRIVATE = process.env.WEBHOOK_ALLOW_PRIVATE === '1';
const WEBHOOK_EVENTS = new Set(['star', 'comment', 'version']);

const stmtWebhookInsert = db.prepare(`
  INSERT INTO webhooks (id, userId, gameId, url, secret, events, active, lastStatus, lastAt, createdAt)
  VALUES (@id, @userId, @gameId, @url, @secret, @events, 1, '', '', @createdAt)
`);
const stmtWebhooksByGame = db.prepare(
  'SELECT * FROM webhooks WHERE gameId = ? ORDER BY createdAt DESC'
);
const stmtWebhookById = db.prepare('SELECT * FROM webhooks WHERE id = ?');
const stmtWebhookDelete = db.prepare('DELETE FROM webhooks WHERE id = ? AND userId = ?');
const stmtWebhookCount = db.prepare(
  'SELECT COUNT(*) AS c FROM webhooks WHERE gameId = ?'
);
const stmtWebhookStatus = db.prepare(
  'UPDATE webhooks SET lastStatus = ?, lastAt = ? WHERE id = ?'
);
const stmtWebhooksForEvent = db.prepare(
  'SELECT * FROM webhooks WHERE gameId = ? AND active = 1'
);

function webhookView(row, withSecret) {
  const view = {
    id: row.id,
    gameId: row.gameId,
    url: row.url,
    events: String(row.events || '').split(',').filter(Boolean),
    active: !!row.active,
    lastStatus: row.lastStatus || '',
    lastAt: row.lastAt || '',
    createdAt: row.createdAt
  };
  if (withSecret) view.secret = row.secret ? '已设置' : '';
  return view;
}

function listWebhooks(gameId) {
  return stmtWebhooksByGame.all(String(gameId)).map((r) => webhookView(r, true));
}

function createWebhook(userId, gameId, url, events, secret) {
  if (stmtWebhookCount.get(String(gameId)).c >= WEBHOOK_MAX_PER_GAME) {
    const err = new Error(`每个项目最多 ${WEBHOOK_MAX_PER_GAME} 个 Webhook`);
    err.status = 400;
    throw err;
  }
  const row = {
    id: 'wh_' + crypto.randomBytes(8).toString('hex'),
    userId: String(userId),
    gameId: String(gameId),
    url,
    secret: String(secret || '').slice(0, 128),
    events: events.join(','),
    createdAt: new Date().toISOString()
  };
  stmtWebhookInsert.run(row);
  return webhookView(stmtWebhookById.get(row.id), true);
}

function deleteWebhook(userId, id) {
  return stmtWebhookDelete.run(String(id || ''), String(userId)).changes > 0;
}

// 内网 / 保留地址判定（简化版，够挡住常见 SSRF 目标）
function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '[::1]' || host === '0.0.0.0') return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  // 其他形式（IPv6 / 域名）放行，生产环境建议再叠一层 DNS 解析校验
  return false;
}

function validateWebhookUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch (e) {
    return { error: 'URL 格式不正确' };
  }
  if (!/^https?:$/.test(parsed.protocol)) return { error: '只支持 http / https 地址' };
  if (parsed.hostname.includes(' ')) return { error: 'URL 不合法' };
  if (!WEBHOOK_ALLOW_PRIVATE && isBlockedHost(parsed.hostname)) {
    return { error: '不允许指向内网 / 本机地址（联调可设 WEBHOOK_ALLOW_PRIVATE=1）' };
  }
  if (String(raw).length > 500) return { error: 'URL 过长' };
  return { url: parsed.toString() };
}

// 简单队列：最多 3 个并发，失败只记状态，绝不影响主请求
const webhookQueue = [];
let webhookRunning = 0;
const WEBHOOK_CONCURRENCY = 3;

function signPayload(secret, body) {
  if (!secret) return '';
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

async function deliverWebhook(hook, event, payload) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'MiniGameHub-Webhook/1.0',
    'X-GameHub-Event': event,
    'X-GameHub-Delivery': payload.deliveryId
  };
  const sig = signPayload(hook.secret, body);
  if (sig) headers['X-GameHub-Signature-256'] = sig;

  try {
    const res = await axios.post(hook.url, body, {
      headers,
      timeout: WEBHOOK_TIMEOUT,
      maxRedirects: 0,
      validateStatus: () => true,
      responseType: 'text',
      transformRequest: [(d) => d] // 原样发送 JSON 字符串，保证签名一致
    });
    stmtWebhookStatus.run('HTTP ' + res.status, new Date().toISOString(), hook.id);
  } catch (e) {
    const msg = e.code ? 'ERR ' + e.code : 'ERR ' + String(e.message || '').slice(0, 60);
    stmtWebhookStatus.run(msg, new Date().toISOString(), hook.id);
  }
}

function drainWebhookQueue() {
  while (webhookRunning < WEBHOOK_CONCURRENCY && webhookQueue.length) {
    const job = webhookQueue.shift();
    webhookRunning += 1;
    deliverWebhook(job.hook, job.event, job.payload).finally(() => {
      webhookRunning -= 1;
      if (webhookQueue.length) setImmediate(drainWebhookQueue);
    });
  }
}

// 对外只暴露这一个入口：同步返回，投递完全异步
function emitGameEvent(event, project, data, actor) {
  if (!project || !WEBHOOK_EVENTS.has(event)) return 0;
  let hooks;
  try {
    hooks = stmtWebhooksForEvent
      .all(String(project.id))
      .filter((h) => String(h.events || '').split(',').includes(event));
  } catch (e) {
    console.error('[webhook] 读取配置失败:', e.message);
    return 0;
  }
  if (!hooks.length) return 0;

  const base = process.env.PUBLIC_BASE_URL || '';
  for (const hook of hooks) {
    const payload = {
      event,
      deliveryId: 'dlv_' + crypto.randomBytes(8).toString('hex'),
      sentAt: new Date().toISOString(),
      repo: {
        id: project.id,
        name: project.name,
        url: base ? `${base}/g/${project.id}` : `/g/${project.id}`,
        currentVersion: project.currentVersion
      },
      actor: actor ? { id: actor.id, username: actor.username } : null,
      data: data || {}
    };
    webhookQueue.push({ hook, event, payload });
  }
  setImmediate(drainWebhookQueue);
  return hooks.length;
}

function sendTestWebhook(hook) {
  webhookQueue.push({
    hook,
    event: 'ping',
    payload: {
      event: 'ping',
      deliveryId: 'dlv_' + crypto.randomBytes(8).toString('hex'),
      sentAt: new Date().toISOString(),
      repo: { id: hook.gameId },
      actor: null,
      data: { message: '这是一条来自 Mini GameHub 的测试推送' }
    }
  });
  setImmediate(drainWebhookQueue);
}

// ---------- 关注 ----------
function gameCountByUser(userId) {
  return stmtGameCountByUser.get(String(userId || '')).c;
}
function starCountByUser(userId) {
  return stmtStarCountByUser.get(String(userId || '')).c;
}
function followerCount(userId) {
  return stmtFollowerCount.get(String(userId || '')).c;
}
function followingCount(userId) {
  return stmtFollowingCount.get(String(userId || '')).c;
}
function hasFollow(followerId, followingId) {
  if (!followerId || !followingId) return false;
  return !!stmtHasFollow.get(String(followerId), String(followingId));
}
function toggleFollow(followerId, followingId) {
  if (hasFollow(followerId, followingId)) {
    stmtRemoveFollow.run(String(followerId), String(followingId));
    return { following: false, followerCount: followerCount(followingId) };
  }
  stmtAddFollow.run(String(followerId), String(followingId), new Date().toISOString());
  return { following: true, followerCount: followerCount(followingId) };
}

// ---------- 版本定位 ----------
function pickVersion(project, versionParam) {
  if (!versionParam) {
    return (
      project.versions.find((v) => v.version === project.currentVersion) ||
      project.versions[project.versions.length - 1]
    );
  }
  const wanted = parseInt(versionParam, 10);
  if (!Number.isFinite(wanted)) return null;
  return project.versions.find((v) => v.version === wanted) || null;
}

// 版本实际目录 / 文件
function versionRoot(project, version) {
  if (!version) return '';
  if (project.type === 'single') return '';
  return path.join(UPLOAD_DIR, version.dir || '');
}

function versionSingleFile(version) {
  if (!version || !version.file) return '';
  return path.join(UPLOAD_DIR, version.file);
}

function versionExists(project, version) {
  if (!version) return false;
  // 云端版本以 manifest 为准，不再看本地目录
  if (versionInCloud(version)) return !!version.manifest;
  if (project.type === 'single') return !!version.file && fs.existsSync(versionSingleFile(version));
  const dir = versionRoot(project, version);
  return !!dir && fs.existsSync(dir);
}

function projectView(g, extra) {
  const opts = extra || {};
  const current = pickVersion(g, g.currentVersion);
  const hasPreview =
    g.type === 'single'
      ? !!current && versionExists(g, current)
      : !!current && !!current.entry && versionExists(g, current);

  return {
    id: g.id,
    type: g.type,
    isZip: g.isZip,
    name: g.name,
    description: g.description,
    cover: g.cover,
    plays: g.plays,
    author: g.author,
    userId: g.userId,
    tags: g.tags,
    size: g.size,
    fileCount: g.fileCount,
    entry: g.entry,
    hasPreview,
    storage: g.storage || 'local',
    starCount: Number(opts.starCount) || 0,
    commentCount: Number(opts.commentCount) || 0,
    starred: !!opts.starred,
    currentVersion: g.currentVersion,
    updatedAt: g.updatedAt,
    createdAt: g.createdAt,
    versions: g.versions.map((v) => ({
      version: v.version,
      entry: v.entry,
      size: v.size,
      fileCount: v.fileCount,
      createdAt: v.createdAt
    }))
  };
}

// 带社交数据的视图：starCount / commentCount / starred
function viewWithSocial(g, userId) {
  return projectView(g, {
    starCount: starCount(g.id),
    commentCount: commentCount(g.id),
    starred: !!userId && hasStar(userId, g.id)
  });
}

// 批量版本：计数用 GROUP BY，当前用户 Star 过的项目一次捞成 Set，全程无循环查库
function viewsWithSocial(list, userId) {
  const starMap = starCountMap();
  const commentMap = commentCountMap();
  const mine = new Set(
    userId
      ? db.prepare('SELECT gameId FROM stars WHERE userId = ?').all(String(userId)).map((r) => r.gameId)
      : []
  );
  return list.map((g) =>
    projectView(g, {
      starCount: starMap.get(g.id) || 0,
      commentCount: commentMap.get(g.id) || 0,
      starred: mine.has(g.id)
    })
  );
}

// 可选登录：带了有效 token 就挂 req.user，没带也不拦
function optionalAuth(req, res, next) {
  const auth = authenticate(req);
  if (auth) {
    req.user = auth.user;
    req.authVia = auth.via; // 'jwt' | 'pat'
  }
  next();
}

// ---------- 解压 ----------
function detectEntry(dir) {
  for (const name of ['index.html', 'Index.html', 'index.htm']) {
    const full = path.join(dir, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) return name;
  }
  const candidates = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && /\.html?$/i.test(d.name))
    .map((d) => d.name)
    .sort();
  return candidates[0] || '';
}

function flattenSingleRoot(dir) {
  const items = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => !isJunkPath(d.name));
  if (items.length !== 1 || !items[0].isDirectory()) return;
  const inner = path.join(dir, items[0].name);
  const innerItems = fs.readdirSync(inner);
  if (!innerItems.length) return;
  for (const name of innerItems) {
    fs.renameSync(path.join(inner, name), path.join(dir, name));
  }
  fs.rmdirSync(inner);
}

function extractZipTo(zipPath, destDir) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();
  let totalBytes = 0;
  let fileCount = 0;

  fs.mkdirSync(destDir, { recursive: true });

  for (const entry of entries) {
    const rawName = String(entry.entryName || '').replace(/\\/g, '/');
    if (!rawName || rawName.endsWith('/')) continue;
    if (isJunkPath(rawName)) continue;

    const attr = (entry.header && entry.header.attr) || 0;
    const unixMode = (attr >>> 16) & 0xf000;
    if (unixMode === 0xa000) continue; // 符号链接

    const data = entry.getData();
    totalBytes += data.length;
    if (totalBytes > MAX_UNZIP_BYTES) {
      throw Object.assign(new Error('解压后体积超过上限（300MB）'), { status: 400 });
    }
    fileCount += 1;
    if (fileCount > MAX_UNZIP_FILES) {
      throw Object.assign(new Error('文件数量超过上限（3000 个）'), { status: 400 });
    }

    const target = safeJoin(destDir, rawName); // Zip Slip 防护
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }

  flattenSingleRoot(destDir);
  return { fileCount, totalBytes };
}

// ---------- 文件树 ----------
function buildTree(dir, relBase, budget) {
  const abs = relBase ? path.join(dir, relBase) : dir;
  let items;
  try {
    items = fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    return [];
  }

  const dirs = [];
  const files = [];

  for (const item of items) {
    if (budget.left <= 0) break;
    if (isJunkPath(item.name)) continue;
    const rel = relBase ? relBase + '/' + item.name : item.name;

    if (item.isDirectory()) {
      dirs.push({
        name: item.name,
        path: rel,
        type: 'dir',
        children: buildTree(dir, rel, budget)
      });
    } else if (item.isFile()) {
      let size = 0;
      try {
        size = fs.statSync(path.join(dir, rel)).size;
      } catch (e) {
        size = 0;
      }
      files.push({ name: item.name, path: rel, type: 'file', size });
      budget.left -= 1;
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return dirs.concat(files);
}

// ---------- 云端（S3 兼容）存储 helpers ----------
function versionInCloud(version) {
  return !!version && version.storage === 's3';
}

function parseManifest(version) {
  if (!version || !version.manifest) return [];
  try {
    const arr = JSON.parse(version.manifest);
    return Array.isArray(arr) ? arr.filter((f) => f && f.path) : [];
  } catch (e) {
    return [];
  }
}

// 用 manifest 还原 buildTree 的嵌套结构，前端不用改
function buildTreeFromManifest(manifest) {
  const root = { children: new Map() };
  const LIMIT = 3000;
  let count = 0;

  for (const f of manifest) {
    if (count >= LIMIT) break;
    const parts = String(f.path).split('/').filter(Boolean);
    if (!parts.length) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const name = parts[i];
      if (!node.children.has(name)) {
        node.children.set(name, { dir: true, name, path: parts.slice(0, i + 1).join('/'), children: new Map() });
      }
      node = node.children.get(name);
    }
    const fileName = parts[parts.length - 1];
    node.children.set(fileName, {
      dir: false,
      name: fileName,
      path: f.path,
      size: Number(f.size) || 0
    });
    count += 1;
  }

  const toArray = (node) => {
    const dirs = [];
    const files = [];
    for (const child of node.children.values()) {
      if (child.dir) {
        dirs.push({
          name: child.name,
          path: child.path,
          type: 'dir',
          children: toArray(child)
        });
      } else {
        files.push({ name: child.name, path: child.path, type: 'file', size: child.size });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return dirs.concat(files);
  };
  return toArray(root);
}

// 云端读取单文件文本
async function readCloudText(project, version, relPath, maxBytes) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..')) {
    throw Object.assign(new Error('非法路径'), { status: 400 });
  }
  const key = objectStorage.fileKey(project.id, version.version, rel);
  const info = await objectStorage.head(key);
  if (!info.exists) return null;
  if (maxBytes && info.size > maxBytes) {
    return { tooLarge: true, size: info.size, key };
  }
  const { buffer } = await objectStorage.getBuffer(key);
  return { text: buffer.toString('utf8'), size: buffer.length, key, contentType: info.contentType };
}

// 把临时目录推到对象存储，并返回版本所需的字段
async function pushDirToCloud(gameId, versionNumber, absDir) {
  const prefix = objectStorage.prefixOfVersionDir(gameId, versionNumber);
  const result = await objectStorage.putDirectory(prefix, absDir);
  return {
    dir: prefix,
    storage: 's3',
    manifest: JSON.stringify(result.manifest),
    size: result.size,
    fileCount: result.fileCount
  };
}

// 单文件项目推到对象存储（统一成 v<n>/index.html）
async function pushSingleToCloud(gameId, versionNumber, absFile) {
  const prefix = objectStorage.prefixOfVersionDir(gameId, versionNumber);
  const body = fs.readFileSync(absFile);
  await objectStorage.putBuffer(`${prefix}/index.html`, body, {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'public, max-age=300'
  });
  return {
    dir: prefix,
    storage: 's3',
    manifest: JSON.stringify([{ path: 'index.html', size: body.length }]),
    size: body.length,
    fileCount: 1
  };
}

// 更新版本元信息里的 manifest / 体积（文件编辑后用）
function refreshVersionStats(version, manifest) {
  version.manifest = JSON.stringify(manifest);
  version.size = manifest.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  version.fileCount = manifest.length;
  if (!manifest.some((f) => f.path === version.entry)) {
    version.entry = (manifest.find((f) => /\.html?$/i.test(f.path)) || manifest[0] || {}).path || '';
  }
}

function projectTree(project, version) {
  if (!version) return [];
  if (project.type === 'single') {
    return [
      {
        name: project.name + '.html',
        path: 'index.html',
        type: 'file',
        size: version.size,
        virtual: true
      }
    ];
  }
  if (versionInCloud(version)) {
    return buildTreeFromManifest(parseManifest(version));
  }
  const dir = versionRoot(project, version);
  if (!dir || !fs.existsSync(dir)) return [];
  return buildTree(dir, '', { left: 3000 });
}

function findReadme(project, version) {
  if (project.type !== 'zip') return null;
  const dir = versionRoot(project, version);
  if (!dir) return null;
  for (const name of ['README.md', 'readme.md', 'Readme.md', 'README.MD']) {
    const full = path.join(dir, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return { path: name, content: fs.readFileSync(full, 'utf8') };
    }
  }
  return null;
}

function renderMarkdown(md) {
  let html = marked.parse(md || '', { mangle: false, headerIds: false });
  html = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son\w+\s*=\s*'[^']*'/gi, '')
    .replace(/javascript:/gi, '');
  return html;
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// ---------- 鉴权 ----------
function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username }, JWT_SECRET, {
    expiresIn: TOKEN_TTL
  });
}
// 支持两种鉴权头：
//   Authorization: Bearer <JWT>      浏览器登录态
//   Authorization: token  <PAT>      开放平台 / CI / git push 用
function parseAuthHeader(req) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^(Bearer|token)\s+(.+)$/i);
  if (!match) return null;
  return { scheme: match[1].toLowerCase(), value: match[2].trim() };
}

// 返回 { user, via, tokenId? }，无有效凭证返回 null
function authenticate(req) {
  const auth = parseAuthHeader(req);
  if (!auth || !auth.value) return null;

  if (auth.scheme === 'bearer') {
    try {
      const payload = jwt.verify(auth.value, JWT_SECRET);
      const user = findUserById(payload.sub);
      return user ? { user: publicUser(user), via: 'jwt' } : null;
    } catch (e) {
      return null;
    }
  }

  // PAT：先按前缀过滤，再比对哈希
  const row = findTokenByRaw(auth.value);
  if (!row) return null;
  const user = findUserById(row.userId);
  if (!user) return null;

  // lastUsedAt 最多每 60 秒写一次，避免每个请求都产生写操作
  const last = row.lastUsedAt ? Date.parse(row.lastUsedAt) : 0;
  if (!last || Date.now() - last > 60 * 1000) {
    try {
      touchToken(row.id);
    } catch (e) {
      /* 统计用途，失败不影响鉴权 */
    }
  }
  return { user: publicUser(user), via: 'pat', tokenId: row.id };
}

function requireAuth(req, res, next) {
  const auth = parseAuthHeader(req);
  if (!auth) return res.status(401).json({ ok: false, error: '请先登录' });

  const result = authenticate(req);
  if (!result) {
    return res.status(401).json({
      ok: false,
      error:
        auth.scheme === 'token'
          ? 'Token 无效或已被吊销'
          : '登录已过期，请重新登录'
    });
  }
  req.user = result.user;
  req.authVia = result.via;
  next();
}

// ---------- 上传 ----------
const diskStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, TMP_DIR),
  filename: (req, file, cb) => {
    cb(null, 'up_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'));
  }
});

const upload = multer({
  storage: diskStorage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.zip' || ext === '.html' || ext === '.htm') return cb(null, true);
    cb(new Error('只支持 .zip 压缩包或单个 .html 文件'));
  }
});

function parseTags(input) {
  if (!input) return [];
  return String(input)
    .split(/[,，、;；|\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);
}

const app = express();
// 生产环境跑在 Nginx 反代后面：信任一跳代理，req.ip / X-Forwarded-* 才是真实客户端
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));
app.use(express.json({ limit: '3mb' })); // 在线编辑单文件最大 2MB，留点余量

// ---------- PWA：manifest 与 service worker 用正确的 MIME 托管 ----------
// 必须放在 express.static 之前，否则 manifest 会被当成 application/json
app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(ROOT, 'public', 'manifest.json'));
});

app.get('/service-worker.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  // 允许 SW 控制整个站点（放在根路径其实默认就是这个作用域，写出来更明确）
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(ROOT, 'public', 'service-worker.js'));
});

app.use(express.static(path.join(ROOT, 'public')));

// 代码高亮资源走本地依赖
const HLJS_DIR = path.join(ROOT, 'node_modules', '@highlightjs', 'cdn-assets');
if (fs.existsSync(HLJS_DIR)) {
  app.use('/vendor/highlight', express.static(HLJS_DIR, { maxAge: '7d' }));
}

// CodeMirror 5 本地副本（CDN 挂了/被墙时前端自动退回这里）
const CM_DIR = path.join(ROOT, 'node_modules', 'codemirror');
if (fs.existsSync(CM_DIR)) {
  app.use('/vendor/codemirror', express.static(CM_DIR, { maxAge: '7d' }));
}

// ==================== 账号 ====================
// 版本信息：前端/运维都能查
app.get('/api/version', (req, res) => {
  res.json({
    ok: true,
    name: 'Mini GameHub',
    version: APP_VERSION,
    playOrigin: PLAY_ORIGIN || '', // 空字符串表示与主站同源
    storage: objectStorage.config(),
    openApi: {
      tokenPrefix: TOKEN_PREFIX,
      authHeader: 'Authorization: token <PAT>',
      webhookEvents: Array.from(WEBHOOK_EVENTS),
      webhookAllowPrivate: WEBHOOK_ALLOW_PRIVATE
    }
  });
});

app.post('/api/auth/register', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  if (!/^[\w\u4e00-\u9fa5]{2,20}$/.test(username)) {
    return res
      .status(400)
      .json({ ok: false, error: '用户名需 2-20 位，支持中英文、数字、下划线' });
  }
  if (password.length < 6 || password.length > 64) {
    return res.status(400).json({ ok: false, error: '密码需 6-64 位' });
  }

  if (findUserByName(username)) {
    return res.status(409).json({ ok: false, error: '该用户名已被注册' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const user = {
      id: 'u_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
      username,
      passwordHash,
      createdAt: new Date().toISOString()
    };
    insertUser(user);
    res.json({ ok: true, token: signToken(user), user: publicUser(user) });
  } catch (e) {
    if (String(e.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ ok: false, error: '该用户名已被注册' });
    }
    console.error('[register] 失败:', e.message);
    res.status(500).json({ ok: false, error: '注册失败，请稍后重试' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: '请填写用户名和密码' });
  }

  const user = findUserByName(username);
  if (!user) return res.status(401).json({ ok: false, error: '用户名或密码错误' });

  try {
    const matched = await bcrypt.compare(password, user.passwordHash);
    if (!matched) {
      return res.status(401).json({ ok: false, error: '用户名或密码错误' });
    }
    res.json({ ok: true, token: signToken(user), user: publicUser(user) });
  } catch (e) {
    console.error('[login] 失败:', e.message);
    res.status(500).json({ ok: false, error: '登录失败，请稍后重试' });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ ok: true, user: req.user });
});

// ==================== 开放平台：个人访问令牌 ====================
// 生成新 Token（明文只在这一次响应里出现）
app.post('/api/tokens', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length > 40) {
    return res.status(400).json({ ok: false, error: '名称最多 40 字' });
  }
  if (req.authVia === 'pat') {
    return res
      .status(403)
      .json({ ok: false, error: '为安全起见，请用网页登录态管理 Token（PAT 不能签发 PAT）' });
  }
  try {
    const created = createToken(req.user.id, name || '我的 Token');
    res.json({
      ok: true,
      token: created.raw, // 仅此一次
      tokenInfo: created.row,
      notice: '请立即复制保存，服务端只保存了它的 SHA-256 哈希，之后无法再次查看'
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

// Token 列表（绝不返回明文 / 哈希）
app.get('/api/tokens', requireAuth, (req, res) => {
  res.json({ ok: true, tokens: listTokens(req.user.id) });
});

// 吊销
app.delete('/api/tokens/:id', requireAuth, (req, res) => {
  const ok = revokeToken(req.user.id, req.params.id);
  if (!ok) return res.status(404).json({ ok: false, error: 'Token 不存在' });
  res.json({ ok: true, revoked: req.params.id, tokens: listTokens(req.user.id) });
});

// ==================== AI 生成项目 ====================
// 兼容 OpenAI Chat Completions 协议的任意服务：DeepSeek / OpenAI / 自建网关
const LLM_BASE_URL = String(process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1')
  .replace(/\/+$/, '');
const LLM_API_KEY = String(process.env.LLM_API_KEY || '').trim();
const LLM_MODEL = String(process.env.LLM_MODEL || 'deepseek-chat');
const LLM_TIMEOUT_MS = Math.min(
  Math.max(parseInt(process.env.LLM_TIMEOUT_MS, 10) || 120000, 10000),
  300000
);
const AI_MAX_PER_DAY = Math.min(
  Math.max(parseInt(process.env.AI_MAX_PER_DAY, 10) || 10, 1),
  100
);
const AI_MAX_CONCURRENT = 2;
const AI_MAX_FILES = 20;
const AI_MAX_FILE_BYTES = 200 * 1024;
const AI_MAX_TOTAL_BYTES = 800 * 1024;
const AI_PROMPT_MAX = 500;

const AI_ALLOWED_EXT = new Set([
  '.html', '.htm', '.css', '.js', '.json', '.md', '.txt', '.svg'
]);

const stmtAiInsert = db.prepare(`
  INSERT INTO ai_generations (id, userId, gameId, prompt, model, tokens, ms, ok, error, createdAt)
  VALUES (@id, @userId, @gameId, @prompt, @model, @tokens, @ms, @ok, @error, @createdAt)
`);
const stmtAiCountToday = db.prepare(
  "SELECT COUNT(*) AS c FROM ai_generations WHERE userId = ? AND ok = 1 AND createdAt >= ?"
);
const stmtAiRecent = db.prepare(
  'SELECT * FROM ai_generations WHERE userId = ? ORDER BY createdAt DESC LIMIT ?'
);

let aiRunning = 0;

function aiQuotaUsed(userId) {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  return stmtAiCountToday.get(String(userId), since).c;
}

function aiLog(entry) {
  try {
    stmtAiInsert.run({
      id: 'ai_' + crypto.randomBytes(8).toString('hex'),
      userId: String(entry.userId),
      gameId: entry.gameId || '',
      prompt: String(entry.prompt || '').slice(0, 1000),
      model: entry.model || LLM_MODEL,
      tokens: Number(entry.tokens) || 0,
      ms: Number(entry.ms) || 0,
      ok: entry.ok ? 1 : 0,
      error: String(entry.error || '').slice(0, 300),
      createdAt: new Date().toISOString()
    });
  } catch (e) {
    console.error('[ai] 记录写入失败:', e.message);
  }
}

// ---------- 请求大模型 ----------
const AI_SYSTEM_PROMPT = `你是一个资深 HTML5 小游戏工程师。根据用户描述，直接输出一个可以双击打开就玩的完整小游戏。
必须只返回一个 JSON 对象，不要任何解释文字，不要 Markdown 代码块。格式：
{
  "name": "游戏名（中文，≤20 字）",
  "description": "一句话简介（≤60 字）",
  "tags": ["HTML5", "Canvas", "动作"],
  "files": [
    { "path": "index.html", "content": "<!DOCTYPE html>..." },
    { "path": "style.css", "content": "..." },
    { "path": "script.js", "content": "..." }
  ]
}
硬性要求：
1. 必须包含 index.html，并在其中用相对路径引用 style.css 与 script.js。
2. 只用原生 HTML/CSS/JS，禁止外链 CDN、禁止 import、禁止 fetch 外部资源。
3. 代码要完整可运行，不许写 TODO 或省略号。
4. 适配手机与桌面，canvas 自适应窗口，键盘与触屏都要能操作。
5. 用 requestAnimationFrame 驱动主循环，有开始/失败/重开流程。
6. files 里所有 content 必须是可直接写入文件的完整文本，JSON 字符串要正确转义（换行用 \\n）。`;

function aiUserPrompt(prompt, name) {
  return (
    `请生成一个可以直接运行的小游戏。需求：${prompt}` +
    (name ? `\n项目名称请用：${name}` : '')
  );
}

async function callLlm(prompt, name, useJsonMode) {
  const payload = {
    model: LLM_MODEL,
    temperature: 0.7,
    max_tokens: 8000,
    messages: [
      { role: 'system', content: AI_SYSTEM_PROMPT },
      { role: 'user', content: aiUserPrompt(prompt, name) }
    ]
  };
  if (useJsonMode) payload.response_format = { type: 'json_object' };

  const res = await axios.post(`${LLM_BASE_URL}/chat/completions`, payload, {
    headers: {
      Authorization: 'Bearer ' + LLM_API_KEY,
      'Content-Type': 'application/json'
    },
    timeout: LLM_TIMEOUT_MS,
    validateStatus: () => true,
    maxContentLength: 32 * 1024 * 1024,
    maxBodyLength: 32 * 1024 * 1024
  });

  if (res.status < 200 || res.status >= 300) {
    const detail =
      (res.data && res.data.error && (res.data.error.message || res.data.error)) ||
      (typeof res.data === 'string' ? res.data.slice(0, 200) : '');
    const err = new Error(
      `模型接口返回 ${res.status}${detail ? '：' + String(detail).slice(0, 200) : ''}`
    );
    err.status = res.status === 401 || res.status === 403 ? 502 : 502;
    err.upstreamStatus = res.status;
    throw err;
  }

  const choice = res.data && res.data.choices && res.data.choices[0];
  const content = choice && choice.message && choice.message.content;
  if (!content || typeof content !== 'string') {
    throw Object.assign(new Error('模型没有返回内容'), { status: 502 });
  }
  return {
    content,
    usage: (res.data && res.data.usage) || {},
    model: (res.data && res.data.model) || LLM_MODEL
  };
}

// ---------- 健壮 JSON 解析 ----------
function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '').trim();
}

// 去掉 ```json ... ``` 包裹（模型最常见的“礼貌”）
function stripCodeFence(text) {
  const t = stripBom(text);
  const m = t.match(/```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/);
  if (m && m[1]) {
    const inner = m[1].trim();
    // 只有当围栏里像 JSON 时才整体替换，否则保留原文交给后面的兜底
    if (/^[{[]/.test(inner)) return inner;
  }
  return t;
}

// 从任意文本里抠出第一个括号配平的 JSON 对象（跳过字符串里的括号）
function extractJsonObject(text) {
  const t = String(text || '');
  const start = t.indexOf('{');
  if (start < 0) return '';
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < t.length; i += 1) {
    const ch = t[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return t.slice(start, i + 1);
    }
  }
  return '';
}

// 常见语法小瑕疵修复：尾逗号、中文引号、注释
function repairJson(raw) {
  let t = String(raw || '');
  t = t.replace(/^\uFEFF/, '');
  t = t.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'");
  t = t.replace(/\/\*[\s\S]*?\*\//g, '');
  t = t.replace(/(^|[^:"'\\])\/\/[^\n\r]*/g, '$1'); // 保 http:// 这类
  t = t.replace(/,\s*([}\]])/g, '$1');
  return t;
}

function tryParseJson(text) {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch (e) {
    return null;
  }
}

// 兜底：模型不按格式给 JSON，而是给了几个带语言标记的代码块
const FENCE_FILE_HINTS = [
  { re: /^html?$/i, path: 'index.html' },
  { re: /^css$/i, path: 'style.css' },
  { re: /^(js|javascript)$/i, path: 'script.js' },
  { re: /^json$/i, path: 'data.json' },
  { re: /^markdown|^md$/i, path: 'README.md' }
];

function salvagFromFences(text) {
  const files = [];
  const seen = new Set();
  const re = /```([a-zA-Z0-9_./-]*)[ \t]*([^\n]*)\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const lang = (m[1] || '').toLowerCase().trim();
    const meta = (m[2] || '').trim();
    const body = m[3] || '';
    if (!body.trim()) continue;

    let filename = '';
    // ```html index.html 这种写法
    const metaFile = meta.match(/([A-Za-z0-9_./-]+\.(?:html?|css|js|json|md|svg))/i);
    if (metaFile) filename = metaFile[1];
    if (!filename && /^[A-Za-z0-9_./-]+\.(html?|css|js|json|md|svg)$/i.test(lang)) {
      filename = lang;
    }
    if (!filename) {
      const hint = FENCE_FILE_HINTS.find((h) => h.re.test(lang));
      filename = hint ? hint.path : '';
    }
    if (!filename) continue;

    filename = filename.replace(/^\.?\//, '');
    if (seen.has(filename)) continue;
    seen.add(filename);
    files.push({ path: filename, content: body });
  }
  return files;
}

// 返回 { files: [{path, content}], name, description, tags }
function parseModelOutput(text) {
  const candidates = [];
  const raw = stripBom(text);

  candidates.push(raw);
  candidates.push(stripCodeFence(raw));
  const objText = extractJsonObject(raw);
  if (objText) {
    candidates.push(objText);
    candidates.push(repairJson(objText));
  }
  candidates.push(repairJson(stripCodeFence(raw)));

  for (const c of candidates) {
    const data = tryParseJson(c);
    if (!data) continue;
    const files = normalizeFilesInput(data);
    if (files.length) {
      return {
        files,
        name: typeof data.name === 'string' ? data.name.trim() : '',
        description:
          typeof data.description === 'string' ? data.description.trim() : '',
        tags: Array.isArray(data.tags) ? data.tags : []
      };
    }
  }

  // 最后一招：从代码块里拼文件
  const salvaged = salvagFromFences(raw);
  if (salvaged.length) {
    return { files: salvaged, name: '', description: '', tags: [] };
  }

  const err = new Error('无法解析模型返回的代码，请重试或换个描述');
  err.status = 502;
  err.rawPreview = raw.slice(0, 400);
  throw err;
}

// files 支持 [{path, content}] 或 { "index.html": "..." }
function normalizeFilesInput(data) {
  const out = [];
  const push = (p, c) => {
    const filePath = String(p || '').trim();
    const content = typeof c === 'string' ? c : (c == null ? '' : String(c));
    if (!filePath || !content.trim()) return;
    out.push({ path: filePath, content });
  };

  if (Array.isArray(data.files)) {
    for (const f of data.files) {
      if (!f || typeof f !== 'object') continue;
      push(f.path || f.name || f.filename, f.content || f.code || f.text || '');
    }
  } else if (data.files && typeof data.files === 'object') {
    for (const k of Object.keys(data.files)) push(k, data.files[k]);
  } else if (Array.isArray(data.code)) {
    for (const f of data.code) {
      if (f && typeof f === 'object') push(f.path || f.name, f.content || f.code);
    }
  } else {
    // 单文件形态：{ html: "...", css: "...", js: "..." }
    if (typeof data.html === 'string') push('index.html', data.html);
    if (typeof data.css === 'string') push('style.css', data.css);
    if (typeof data.js === 'string') push('script.js', data.js);
    if (typeof data.javascript === 'string') push('script.js', data.javascript);
  }
  return sanitizeFiles(out);
}

// 路径与体积校验，返回可落盘的干净列表
function sanitizeFiles(files) {
  const result = [];
  const seen = new Set();
  let total = 0;

  for (const f of files) {
    let rel = String(f.path || '')
      .replace(/\\/g, '/')
      .replace(/^\.?\//, '')
      .trim();
    if (!rel) continue;
    if (rel.startsWith('/') || /^[a-zA-Z]:\//.test(rel)) continue;
    if (rel.split('/').some((seg) => seg === '..' || seg === '')) continue;
    if (rel.length > 120) continue;

    const ext = path.extname(rel).toLowerCase();
    if (!AI_ALLOWED_EXT.has(ext)) continue;

    const content = String(f.content || '').replace(/^\uFEFF/, '');
    if (!content.trim()) continue;
    if (Buffer.byteLength(content) > AI_MAX_FILE_BYTES) continue;
    if (seen.has(rel.toLowerCase())) continue;

    total += Buffer.byteLength(content);
    if (total > AI_MAX_TOTAL_BYTES) break;

    seen.add(rel.toLowerCase());
    result.push({ path: rel, content });
    if (result.length >= AI_MAX_FILES) break;
  }

  if (!result.length) return result;

  // 没有 index.html：把唯一的 html 改名，或补一个
  const hasIndex = result.some((f) => f.path.toLowerCase() === 'index.html');
  if (!hasIndex) {
    const firstHtml = result.find((f) => /\.html?$/i.test(f.path) && !f.path.includes('/'));
    if (firstHtml) firstHtml.path = 'index.html';
  }
  return result;
}

// 把生成的文件落到 uploads/<id>/v1/
function writeGeneratedProject(files) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  const relDir = path.join(id, 'v1');
  const destDir = path.join(UPLOAD_DIR, relDir);
  fs.mkdirSync(destDir, { recursive: true });

  let size = 0;
  for (const f of files) {
    const target = safeJoin(destDir, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, 'utf8');
    size += Buffer.byteLength(f.content);
  }

  return {
    id,
    relDir,
    size,
    fileCount: files.length,
    entry: detectEntry(destDir) || 'index.html'
  };
}

// ==================== 上传 / 发布新版本 ====================
app.post('/api/upload', requireAuth, (req, res) => {
  upload.single('game')(req, res, async (err) => {
    if (err) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? '文件过大，最大 50MB'
          : err.message || '上传失败';
      return res.status(400).json({ ok: false, error: msg });
    }
    if (!req.file) {
      return res
        .status(400)
        .json({ ok: false, error: '请选择要上传的文件（字段名 game）' });
    }

    const tmpPath = req.file.path;
    const ext = path.extname(req.file.originalname).toLowerCase();
    const isZipFile = ext === '.zip';
    const updateId = String(req.body.gameId || '').trim();

    try {
      // ---------- 更新已有项目的版本 ----------
      if (updateId) {
        const project = getGame(updateId);
        if (!project) {
          return res.status(404).json({ ok: false, error: '要更新的项目不存在' });
        }

        // 校验必须是原作者（无主老数据允许任意登录用户接管）
        if (project.userId && project.userId !== req.user.id) {
          return res
            .status(403)
            .json({ ok: false, error: '只能给自己的项目发布新版本' });
        }
        if (project.type === 'zip' && !isZipFile) {
          return res.status(400).json({
            ok: false,
            error: '多文件项目请上传 .zip 包（单个 .html 不能作为新版本）'
          });
        }
        if (project.type === 'single' && isZipFile) {
          return res.status(400).json({
            ok: false,
            error: '单文件项目请上传 .html；要换成多文件项目请新建'
          });
        }

        const nextVersion =
          project.versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;

        let newVersion;
        const nowIso = new Date().toISOString();

        if (isZipFile) {
          if (objectStorage.enabled) {
            // 云端：解压到临时目录 → 逐个对象推送 → 原始 zip 也存一份 → 清临时目录
            const tmpDir = path.join(TMP_DIR, 'unz_' + crypto.randomBytes(6).toString('hex'));
            const stats = await extractZipTo(tmpPath, tmpDir);
            const entry = detectEntry(tmpDir);
            const pushed = await pushDirToCloud(project.id, nextVersion, tmpDir);
            const zKey = objectStorage.zipKey(project.id, nextVersion);
            try {
              await objectStorage.putBuffer(zKey, fs.readFileSync(tmpPath), {
                contentType: 'application/zip',
                cacheControl: 'private, max-age=0'
              });
            } catch (e) {
              console.error('[upload] zip 原件上传失败（不影响预览）:', e.message);
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });

            newVersion = normalizeVersion({
              version: nextVersion,
              dir: pushed.dir,
              storage: 's3',
              manifest: pushed.manifest,
              zipKey: zKey,
              entry,
              size: pushed.size,
              fileCount: pushed.fileCount || stats.fileCount,
              createdAt: nowIso
            });
          } else {
            const relDir = path.join(project.id, 'v' + nextVersion);
            const destDir = path.join(UPLOAD_DIR, relDir);
            const stats = await extractZipTo(tmpPath, destDir);
            newVersion = normalizeVersion({
              version: nextVersion,
              dir: relDir,
              storage: 'local',
              entry: detectEntry(destDir),
              size: req.file.size,
              fileCount: stats.fileCount,
              createdAt: nowIso
            });
          }
        } else if (objectStorage.enabled) {
          // 云端单文件：统一放到 v<n>/index.html
          const pushed = await pushSingleToCloud(project.id, nextVersion, tmpPath);
          newVersion = normalizeVersion({
            version: nextVersion,
            dir: pushed.dir,
            storage: 's3',
            manifest: pushed.manifest,
            size: pushed.size,
            fileCount: 1,
            entry: 'index.html',
            createdAt: nowIso
          });
        } else {
          let fileName = Date.now() + '-v' + nextVersion + '.html';
          while (fs.existsSync(path.join(UPLOAD_DIR, fileName))) {
            fileName = Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.html';
          }
          fs.renameSync(tmpPath, path.join(UPLOAD_DIR, fileName));
          newVersion = normalizeVersion({
            version: nextVersion,
            file: fileName,
            storage: 'local',
            entry: '',
            size: req.file.size,
            fileCount: 1,
            createdAt: nowIso
          });
        }

        // 只更新用户这次填了的字段
        const newName = (req.body.name || '').trim();
        const newDesc = (req.body.description || '').trim();
        const newCover = (req.body.cover || '').trim();
        const newTags = parseTags(req.body.tags);
        if (newName) project.name = newName;
        if (newDesc) project.description = newDesc;
        if (newCover) project.cover = newCover;
        if (newTags.length) project.tags = newTags;

        project.versions.push(newVersion);
        project.currentVersion = newVersion.version;
        project.entry = newVersion.entry;
        project.size = newVersion.size;
        project.fileCount = newVersion.fileCount;
        project.updatedAt = newVersion.createdAt;
        if (!project.userId) project.userId = req.user.id; // 老数据接管

        saveGame(project);
        emitGameEvent(
          'version',
          project,
          {
            version: newVersion.version,
            previousVersion:
              project.versions.length > 1
                ? project.versions[project.versions.length - 2].version
                : null,
            entry: newVersion.entry,
            size: newVersion.size,
            fileCount: newVersion.fileCount
          },
          req.user
        );
        return res.json({
          ok: true,
          updated: true,
          version: newVersion.version,
          game: viewWithSocial(project, req.user.id)
        });
      }

      // ---------- 新建项目 ----------
      const id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
      const baseName =
        (req.body.name || '').trim() || path.parse(req.file.originalname).name;

      let project;

      const createdAtIso = new Date().toISOString();

      if (isZipFile && objectStorage.enabled) {
        // 云端建项目：临时解压 → 推送 games/<id>/v1/** → 存原始 zip
        const tmpDir = path.join(TMP_DIR, 'unz_' + crypto.randomBytes(6).toString('hex'));
        const stats = await extractZipTo(tmpPath, tmpDir);
        const entry = detectEntry(tmpDir);
        const pushed = await pushDirToCloud(id, 1, tmpDir);
        const zKey = objectStorage.zipKey(id, 1);
        try {
          await objectStorage.putBuffer(zKey, fs.readFileSync(tmpPath), {
            contentType: 'application/zip',
            cacheControl: 'private, max-age=0'
          });
        } catch (e) {
          console.error('[upload] zip 原件上传失败（不影响预览）:', e.message);
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });

        project = normalizeProject({
          id,
          type: 'zip',
          isZip: true,
          storage: 's3',
          name: baseName,
          description: (req.body.description || '').trim(),
          cover: (req.body.cover || '').trim(),
          tags: parseTags(req.body.tags),
          plays: 0,
          author: req.user.username,
          userId: req.user.id,
          versions: [
            {
              version: 1,
              dir: pushed.dir,
              storage: 's3',
              manifest: pushed.manifest,
              zipKey: zKey,
              entry,
              size: pushed.size,
              fileCount: pushed.fileCount || stats.fileCount,
              createdAt: createdAtIso
            }
          ],
          currentVersion: 1,
          createdAt: createdAtIso,
          updatedAt: createdAtIso
        });
      } else if (isZipFile) {
        const relDir = path.join(id, 'v1');
        const destDir = path.join(UPLOAD_DIR, relDir);
        const stats = await extractZipTo(tmpPath, destDir);
        const entry = detectEntry(destDir);

        project = normalizeProject({
          id,
          type: 'zip',
          isZip: true,
          storage: 'local',
          name: baseName,
          description: (req.body.description || '').trim(),
          cover: (req.body.cover || '').trim(),
          tags: parseTags(req.body.tags),
          plays: 0,
          author: req.user.username,
          userId: req.user.id,
          versions: [
            {
              version: 1,
              dir: relDir,
              storage: 'local',
              entry,
              size: req.file.size,
              fileCount: stats.fileCount,
              createdAt: createdAtIso
            }
          ],
          currentVersion: 1,
          createdAt: createdAtIso,
          updatedAt: createdAtIso
        });
      } else if (objectStorage.enabled) {
        const pushed = await pushSingleToCloud(id, 1, tmpPath);
        project = normalizeProject({
          id,
          type: 'single',
          isZip: false,
          storage: 's3',
          name: baseName,
          description: (req.body.description || '').trim(),
          cover: (req.body.cover || '').trim(),
          tags: parseTags(req.body.tags),
          plays: 0,
          author: req.user.username,
          userId: req.user.id,
          versions: [
            {
              version: 1,
              dir: pushed.dir,
              storage: 's3',
              manifest: pushed.manifest,
              entry: 'index.html',
              size: pushed.size,
              fileCount: 1,
              createdAt: createdAtIso
            }
          ],
          currentVersion: 1,
          createdAt: createdAtIso,
          updatedAt: createdAtIso
        });
      } else {
        let fileName = Date.now() + '.html';
        while (fs.existsSync(path.join(UPLOAD_DIR, fileName))) {
          fileName = parseInt(fileName, 10) + 1 + '.html';
        }
        fs.renameSync(tmpPath, path.join(UPLOAD_DIR, fileName));

        project = normalizeProject({
          id,
          type: 'single',
          isZip: false,
          name: baseName,
          description: (req.body.description || '').trim(),
          cover: (req.body.cover || '').trim(),
          tags: parseTags(req.body.tags),
          plays: 0,
          author: req.user.username,
          userId: req.user.id,
          versions: [
            {
              version: 1,
              file: fileName,
              entry: '',
              size: req.file.size,
              fileCount: 1,
              createdAt: new Date().toISOString()
            }
          ],
          currentVersion: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      }

      insertGame(project);
      emitGameEvent(
        'version',
        project,
        {
          version: project.currentVersion,
          previousVersion: null,
          entry: project.entry,
          size: project.size,
          fileCount: project.fileCount,
          created: true
        },
        req.user
      );
      res.json({
        ok: true,
        updated: false,
        game: viewWithSocial(project, req.user.id)
      });
    } catch (e) {
      console.error('[upload] 失败:', e.message);
      res
        .status(e.status || 500)
        .json({ ok: false, error: e.message || '上传失败' });
    } finally {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    }
  });
});

// ==================== AI 生成接口 ====================
function aiStatusPayload(user) {
  const used = user ? aiQuotaUsed(user.id) : 0;
  let host = '';
  try {
    host = new URL(LLM_BASE_URL).host;
  } catch (e) {
    host = '';
  }
  return {
    configured: !!LLM_API_KEY,
    model: LLM_MODEL,
    endpoint: host,
    quota: {
      limit: AI_MAX_PER_DAY,
      used,
      remaining: Math.max(0, AI_MAX_PER_DAY - used)
    },
    busy: aiRunning >= AI_MAX_CONCURRENT
  };
}

app.get('/api/ai/status', optionalAuth, (req, res) => {
  res.json({ ok: true, ai: aiStatusPayload(req.user) });
});

app.get('/api/ai/history', requireAuth, (req, res) => {
  const rows = stmtAiRecent.all(String(req.user.id), 10).map((r) => ({
    id: r.id,
    gameId: r.gameId,
    prompt: r.prompt,
    model: r.model,
    tokens: r.tokens,
    ms: r.ms,
    ok: !!r.ok,
    error: r.error,
    createdAt: r.createdAt
  }));
  res.json({ ok: true, history: rows });
});

// 生成一个可运行的小游戏项目：调模型 → 解析 JSON → 落盘 → 建记录
app.post('/api/ai/generate', requireAuth, async (req, res) => {
  const prompt = String(req.body.prompt || '').trim();
  const wantedName = String(req.body.name || '').trim().slice(0, 40);

  if (!LLM_API_KEY) {
    return res.status(503).json({
      ok: false,
      error:
        '服务端还没配置模型密钥：请设置环境变量 LLM_API_KEY（DeepSeek / OpenAI 均可）后重启',
      needConfig: true
    });
  }
  if (prompt.length < 4) {
    return res.status(400).json({ ok: false, error: '请描述一下你想要什么游戏（至少 4 个字）' });
  }
  if (prompt.length > AI_PROMPT_MAX) {
    return res
      .status(400)
      .json({ ok: false, error: `描述最多 ${AI_PROMPT_MAX} 字，太长模型也抓不住重点` });
  }

  const used = aiQuotaUsed(req.user.id);
  if (used >= AI_MAX_PER_DAY) {
    return res.status(429).json({
      ok: false,
      error: `24 小时内最多生成 ${AI_MAX_PER_DAY} 次，已经用完了，过一会儿再来`,
      quota: { limit: AI_MAX_PER_DAY, used }
    });
  }
  if (aiRunning >= AI_MAX_CONCURRENT) {
    return res
      .status(429)
      .json({ ok: false, error: '当前生成任务已满，请稍等十几秒再试' });
  }

  aiRunning += 1;
  const startedAt = Date.now();
  let modelUsed = LLM_MODEL;

  try {
    let out;
    try {
      // 支持 json_object 的服务直接要 JSON，更稳
      out = await callLlm(prompt, wantedName, true);
    } catch (e) {
      if (e.upstreamStatus === 400) {
        // 有些网关不认 response_format，退回普通模式
        out = await callLlm(prompt, wantedName, false);
      } else {
        throw e;
      }
    }
    modelUsed = out.model || LLM_MODEL;

    const parsed = parseModelOutput(out.content);
    const files = sanitizeFiles(parsed.files);
    if (!files.length) {
      const err = new Error('模型返回的代码不完整（没有可用的 html/css/js 文件），请重试');
      err.status = 502;
      throw err;
    }

    let written = writeGeneratedProject(files);
    let cloudFields = null;
    if (objectStorage.enabled) {
      // 先在临时目录里生成，然后整批推到对象存储，最后删掉本地副本
      cloudFields = await pushDirToCloud(written.id, 1, path.join(UPLOAD_DIR, written.relDir));
      rmrf(path.join(UPLOAD_DIR, written.id));
      written = Object.assign({}, written, { dir: cloudFields.dir });
    }
    const now = new Date().toISOString();

    const name =
      (wantedName || parsed.name || prompt.replace(/[\r\n]+/g, ' ').slice(0, 20)).slice(0, 40) ||
      'AI 小游戏';
    const tags = Array.from(
      new Set(
        (Array.isArray(parsed.tags) ? parsed.tags : [])
          .map((t) => String(t).trim().slice(0, 12))
          .filter(Boolean)
          .concat(['AI 生成'])
      )
    ).slice(0, 6);

    const project = normalizeProject({
      id: written.id,
      type: 'zip',
      isZip: true,
      storage: cloudFields ? 's3' : 'local',
      name,
      description:
        (parsed.description || '').slice(0, 200) ||
        `由 AI 根据「${prompt.slice(0, 40)}」生成`,
      cover: '',
      tags,
      plays: 0,
      author: req.user.username,
      userId: req.user.id,
      versions: [
        {
          version: 1,
          dir: cloudFields ? cloudFields.dir : written.relDir,
          storage: cloudFields ? 's3' : 'local',
          manifest: cloudFields ? cloudFields.manifest : '',
          entry: written.entry,
          size: cloudFields ? cloudFields.size : written.size,
          fileCount: cloudFields ? cloudFields.fileCount : written.fileCount,
          createdAt: now
        }
      ],
      currentVersion: 1,
      createdAt: now,
      updatedAt: now
    });

    insertGame(project);
    emitGameEvent(
      'version',
      project,
      {
        version: 1,
        previousVersion: null,
        entry: project.entry,
        size: project.size,
        fileCount: project.fileCount,
        created: true,
        ai: true
      },
      req.user
    );

    const ms = Date.now() - startedAt;
    aiLog({
      userId: req.user.id,
      gameId: project.id,
      prompt,
      model: modelUsed,
      tokens: out.usage && out.usage.total_tokens,
      ms,
      ok: true
    });

    res.json({
      ok: true,
      game: viewWithSocial(project, req.user.id),
      meta: {
        model: modelUsed,
        ms,
        tokens: (out.usage && out.usage.total_tokens) || 0,
        files: files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) })),
        quota: {
          limit: AI_MAX_PER_DAY,
          used: used + 1,
          remaining: Math.max(0, AI_MAX_PER_DAY - used - 1)
        }
      }
    });
  } catch (e) {
    const ms = Date.now() - startedAt;
    const status = e.status || 500;
    console.error('[ai] 生成失败:', e.message);
    aiLog({
      userId: req.user.id,
      prompt,
      model: modelUsed,
      ms,
      ok: false,
      error: e.message
    });

    res.status(status).json({
      ok: false,
      error:
        status === 504 || /timeout/i.test(e.message)
          ? '模型响应超时了，换个更简单的描述再试一次'
          : e.message || '生成失败'
    });
  } finally {
    aiRunning -= 1;
  }
});

// ==================== 列表 / 详情 ====================
app.get('/api/games', optionalAuth, (req, res) => {
  const uid = req.user ? req.user.id : '';
  const keyword = String(req.query.keyword || '').slice(0, 60);
  const tag = String(req.query.tag || '').slice(0, 24);
  const sort = ['latest', 'stars', 'plays'].includes(String(req.query.sort))
    ? String(req.query.sort)
    : 'latest';

  const games = searchGames({ keyword, tag, sort });
  res.json({
    ok: true,
    query: { keyword, tag, sort },
    total: games.length,
    games: viewsWithSocial(games, uid)
  });
});

// 探索：最近 7 天 Star 增长最快的项目
app.get('/api/trending', optionalAuth, (req, res) => {
  const uid = req.user ? req.user.id : '';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 6, 1), 12);
  const { games, weekStars } = listTrendingGames(7, limit);
  const views = viewsWithSocial(games, uid);
  views.forEach((g) => {
    g.weekStars = weekStars.get(g.id) || 0;
  });
  res.json({ ok: true, window: '7d', games: views });
});

// 标签云
app.get('/api/tags', (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 16, 1), 40);
  res.json({ ok: true, tags: topTags(limit) });
});

app.get('/api/my-games', requireAuth, (req, res) => {
  res.json({
    ok: true,
    games: viewsWithSocial(listGamesByUser(req.user.id), req.user.id)
  });
});

// 我 Star 过的项目
app.get('/api/my-stars', requireAuth, (req, res) => {
  res.json({
    ok: true,
    games: viewsWithSocial(listGamesStarredBy(req.user.id), req.user.id)
  });
});

app.get('/api/games/:id', optionalAuth, (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });
  res.json({
    ok: true,
    game: viewWithSocial(project, req.user ? req.user.id : '')
  });
});

// ==================== 用户主页 / 关注 / 动态 ====================
// 用户资料：作品、Star 过的项目、粉丝数、关注数
app.get('/api/users/:username', optionalAuth, (req, res) => {
  const user = findUserByName(req.params.username);
  if (!user) return res.status(404).json({ ok: false, error: '用户不存在' });

  const viewerId = req.user ? req.user.id : '';
  const isSelf = !!viewerId && viewerId === user.id;

  res.json({
    ok: true,
    user: {
      id: user.id,
      username: user.username,
      createdAt: user.createdAt,
      initial: (user.username || '?').trim().charAt(0).toUpperCase() || '?'
    },
    stats: {
      games: gameCountByUser(user.id),
      stars: starCountByUser(user.id),
      followers: followerCount(user.id),
      following: followingCount(user.id)
    },
    isSelf,
    isFollowing: isSelf ? false : hasFollow(viewerId, user.id),
    games: viewsWithSocial(listGamesByUser(user.id), viewerId),
    starredGames: viewsWithSocial(listGamesStarredBy(user.id), viewerId)
  });
});

// 关注 / 取关（切换）；不能关注自己
app.post('/api/users/:username/follow', requireAuth, (req, res) => {
  const target = findUserByName(req.params.username);
  if (!target) return res.status(404).json({ ok: false, error: '用户不存在' });
  if (target.id === req.user.id) {
    return res.status(400).json({ ok: false, error: '不能关注自己' });
  }

  const result = toggleFollow(req.user.id, target.id);
  res.json({
    ok: true,
    following: result.following,
    followerCount: result.followerCount,
    followingCount: followingCount(req.user.id)
  });
});

// 关注动态：我关注的作者最近发布/更新的项目
app.get('/api/feed', requireAuth, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
  const games = listFeedGames(req.user.id, limit);
  res.json({
    ok: true,
    games: viewsWithSocial(games, req.user.id),
    followingCount: followingCount(req.user.id)
  });
});

// Star / 取消 Star（切换）
app.post('/api/games/:id/star', requireAuth, (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const result = toggleStar(req.user.id, project.id);
  if (result.starred) {
    emitGameEvent('star', project, { starCount: result.starCount }, req.user);
  }
  res.json({ ok: true, starred: result.starred, starCount: result.starCount });
});

// ==================== 评论 ====================
app.get('/api/games/:id/comments', (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const comments = listComments(project.id).map((c) => ({
    id: c.id,
    gameId: c.gameId,
    userId: c.userId,
    username: c.username,
    content: c.content,
    createdAt: c.createdAt
  }));

  res.json({ ok: true, comments, total: comments.length });
});

app.post('/api/games/:id/comments', requireAuth, (req, res) => {
  const content = String(req.body.content || '').trim();
  if (!content) {
    return res.status(400).json({ ok: false, error: '评论内容不能为空' });
  }
  if (content.length > 500) {
    return res.status(400).json({ ok: false, error: '评论最多 500 字' });
  }

  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const comment = {
    id: 'c_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
    gameId: project.id,
    userId: req.user.id,
    username: req.user.username,
    content,
    createdAt: new Date().toISOString()
  };

  insertComment(comment);
  const total = commentCount(project.id);
  emitGameEvent(
    'comment',
    project,
    {
      comment: {
        id: comment.id,
        username: comment.username,
        content: comment.content,
        createdAt: comment.createdAt
      },
      total
    },
    req.user
  );

  res.json({ ok: true, comment, total });
});

app.delete('/api/comments/:id', requireAuth, (req, res) => {
  const comment = getComment(req.params.id);
  if (!comment) return res.status(404).json({ ok: false, error: '评论不存在' });

  if (comment.userId !== req.user.id) {
    return res.status(403).json({ ok: false, error: '只能删除自己的评论' });
  }

  removeComment(comment.id);
  res.json({
    ok: true,
    deleted: comment.id,
    total: commentCount(comment.gameId)
  });
});

// ==================== 开放平台：Webhook ====================
function requireGameAuthor(req, res) {
  const project = getGame(req.params.id);
  if (!project) {
    res.status(404).json({ ok: false, error: '项目不存在' });
    return null;
  }
  if (project.userId && project.userId !== req.user.id) {
    res.status(403).json({ ok: false, error: '只有项目作者可以配置 Webhook' });
    return null;
  }
  return project;
}

app.get('/api/games/:id/webhooks', requireAuth, (req, res) => {
  const project = requireGameAuthor(req, res);
  if (!project) return;
  res.json({
    ok: true,
    hooks: listWebhooks(project.id),
    max: WEBHOOK_MAX_PER_GAME,
    allowPrivate: WEBHOOK_ALLOW_PRIVATE
  });
});

app.post('/api/games/:id/webhooks', requireAuth, (req, res) => {
  const project = requireGameAuthor(req, res);
  if (!project) return;

  const checked = validateWebhookUrl(req.body.url);
  if (checked.error) {
    return res.status(400).json({ ok: false, error: checked.error });
  }

  let events = [];
  if (Array.isArray(req.body.events)) {
    events = req.body.events
      .map((e) => String(e).trim())
      .filter((e) => WEBHOOK_EVENTS.has(e));
  } else if (typeof req.body.events === 'string' && req.body.events) {
    events = req.body.events
      .split(',')
      .map((e) => e.trim())
      .filter((e) => WEBHOOK_EVENTS.has(e));
  }
  if (!events.length) events = ['star', 'comment', 'version'];

  try {
    const hook = createWebhook(
      req.user.id,
      project.id,
      checked.url,
      Array.from(new Set(events)),
      req.body.secret
    );
    res.json({ ok: true, hook, hooks: listWebhooks(project.id) });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/webhooks/:id', requireAuth, (req, res) => {
  const hook = stmtWebhookById.get(String(req.params.id));
  if (!hook) return res.status(404).json({ ok: false, error: 'Webhook 不存在' });
  if (hook.userId !== req.user.id) {
    return res.status(403).json({ ok: false, error: '只能删除自己配置的 Webhook' });
  }
  deleteWebhook(req.user.id, hook.id);
  res.json({ ok: true, hooks: listWebhooks(hook.gameId) });
});

// 手动触发一次测试推送（异步，不等结果）
app.post('/api/webhooks/:id/test', requireAuth, (req, res) => {
  const hook = stmtWebhookById.get(String(req.params.id));
  if (!hook) return res.status(404).json({ ok: false, error: 'Webhook 不存在' });
  if (hook.userId !== req.user.id) {
    return res.status(403).json({ ok: false, error: '无权操作该 Webhook' });
  }
  sendTestWebhook(hook);
  res.json({ ok: true, queued: true, message: '测试推送已排队，稍后刷新看最近状态' });
});

// 文件树（支持 ?v= 指定版本）
app.get('/api/games/:id/tree', (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const version = pickVersion(project, req.query.v);
  if (!version) return res.status(404).json({ ok: false, error: '版本不存在' });

  try {
    res.json({
      ok: true,
      isZip: project.isZip,
      version: version.version,
      entry: version.entry,
      tree: projectTree(project, version)
    });
  } catch (e) {
    console.error('[tree] 失败:', e.message);
    res.status(500).json({ ok: false, error: '读取文件树失败' });
  }
});

// 文件内容（支持 ?v=）
app.get('/api/games/:id/blob', async (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const version = pickVersion(project, req.query.v);
  if (!version) return res.status(404).json({ ok: false, error: '版本不存在' });

  const relPath = String(req.query.path || '');
  if (!relPath) return res.status(400).json({ ok: false, error: '缺少 path 参数' });
  if (isJunkPath(relPath)) return res.status(400).json({ ok: false, error: '非法路径' });

  try {
    if (versionInCloud(version)) {
      const rel = project.type === 'single' ? 'index.html' : relPath;
      const got = await readCloudText(project, version, rel, 0);
      if (!got) return res.status(404).json({ ok: false, error: '文件不存在' });
      const buf = Buffer.from(got.text, 'utf8');
      if (isBinaryBuffer(buf)) {
        return res.json({
          ok: true, path: rel, version: version.version, binary: true,
          size: got.size, error: '二进制文件，无法以文本显示'
        });
      }
      return res.json({
        ok: true, path: rel, version: version.version, binary: false,
        size: got.size, truncated: got.size > MAX_BLOB_BYTES,
        content: got.text.slice(0, MAX_BLOB_BYTES), storage: 's3'
      });
    }

    let abs;
    if (project.type === 'single') {
      if (relPath !== 'index.html') {
        return res.status(404).json({ ok: false, error: '文件不存在' });
      }
      abs = versionSingleFile(version);
    } else {
      abs = safeJoin(versionRoot(project, version), relPath);
    }

    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return res.status(404).json({ ok: false, error: '文件不存在' });
    }

    const size = fs.statSync(abs).size;
    const fd = fs.openSync(abs, 'r');
    const readLen = Math.min(size, MAX_BLOB_BYTES);
    const buffer = Buffer.alloc(readLen);
    fs.readSync(fd, buffer, 0, readLen, 0);
    fs.closeSync(fd);

    if (isBinaryBuffer(buffer)) {
      return res.json({
        ok: true,
        path: relPath,
        version: version.version,
        binary: true,
        size,
        error: '二进制文件，无法以文本显示'
      });
    }

    res.json({
      ok: true,
      path: relPath,
      version: version.version,
      binary: false,
      size,
      truncated: size > MAX_BLOB_BYTES,
      content: buffer.toString('utf8')
    });
  } catch (e) {
    console.error('[blob] 失败:', e.message);
    res.status(e.status || 500).json({ ok: false, error: e.message || '读取失败' });
  }
});

// README（支持 ?v=）
app.get('/api/games/:id/readme', async (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const version = pickVersion(project, req.query.v);
  if (!version) return res.status(404).json({ ok: false, error: '版本不存在' });

  if (project.type === 'single') {
    return res.json({
      ok: true,
      exists: false,
      version: version.version,
      html: '',
      note: '单文件项目没有 README.md'
    });
  }

  try {
    let readme;
    if (versionInCloud(version)) {
      const names = ['README.md', 'readme.md', 'Readme.md', 'README.MD'];
      const manifest = parseManifest(version);
      const hit = names.find((n) => manifest.some((f) => f.path === n));
      readme = hit
        ? { path: hit, content: (await readCloudText(project, version, hit, 0)).text }
        : null;
    } else {
      readme = findReadme(project, version);
    }
    if (!readme) return res.json({ ok: true, exists: false, version: version.version, html: '' });
    res.json({
      ok: true,
      exists: true,
      version: version.version,
      path: readme.path,
      html: renderMarkdown(readme.content)
    });
  } catch (e) {
    console.error('[readme] 失败:', e.message);
    res.status(500).json({ ok: false, error: '读取 README 失败' });
  }
});

// 云端下载：单文件直接回流对象；zip 项目优先回流原始压缩包，没有就按 manifest 现场打包
async function downloadFromCloud(project, version, req, res) {
  const filenameBase = project.name + '-v' + version.version;
  try {
    if (project.type === 'single') {
      const key = objectStorage.fileKey(project.id, version.version, 'index.html');
      const info = await objectStorage.head(key);
      if (!info.exists) {
        return res.status(404).json({ ok: false, error: '文件不存在' });
      }
      const got = await objectStorage.getStream(key);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.html')}`
      );
      if (got.contentLength) res.setHeader('Content-Length', got.contentLength);
      return got.stream.pipe(res);
    }

    // 有原始 zip 就直接回流，省一次打包
    if (version.zipKey) {
      const info = await objectStorage.head(version.zipKey);
      if (info.exists) {
        const got = await objectStorage.getStream(version.zipKey);
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.zip')}`
        );
        if (got.contentLength) res.setHeader('Content-Length', got.contentLength);
        res.setHeader('X-Source-Object', version.zipKey);
        return got.stream.pipe(res);
      }
    }

    // 兜底：按 manifest 从对象存储逐个拉回来现场打包
    const manifest = parseManifest(version);
    if (!manifest.length) {
      return res.status(404).json({ ok: false, error: '版本文件已丢失' });
    }
    const zip = new AdmZip();
    for (const f of manifest) {
      // eslint-disable-next-line no-await-in-loop
      const { buffer } = await objectStorage.getBuffer(
        objectStorage.fileKey(project.id, version.version, f.path)
      );
      zip.addFile(f.path, buffer);
    }
    const out = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.zip')}`
    );
    res.setHeader('Content-Length', out.length);
    res.setHeader('X-Source-Object', 'repacked');
    res.send(out);
  } catch (e) {
    console.error('[download:cloud] 失败:', e.message);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: '云端下载失败：' + e.message });
    }
  }
}

// 下载指定版本的源码（adm-zip 动态打包）
app.get('/api/games/:id/download', (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const version = pickVersion(project, req.query.v);
  if (!version) return res.status(404).json({ ok: false, error: '版本不存在' });

  try {
    if (versionInCloud(version)) {
      return downloadFromCloud(project, version, req, res);
    }

    if (project.type === 'single') {
      const abs = versionSingleFile(version);
      if (!abs || !fs.existsSync(abs)) {
        return res.status(404).json({ ok: false, error: '文件不存在' });
      }
      return res.download(abs, project.name + '-v' + version.version + '.html');
    }

    const dir = versionRoot(project, version);
    if (!dir || !fs.existsSync(dir)) {
      return res.status(404).json({ ok: false, error: '版本目录不存在' });
    }

    const zip = new AdmZip();
    zip.addLocalFolder(dir);
    const buffer = zip.toBuffer();

    const filename = project.name + '-v' + version.version + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) {
    console.error('[download] 失败:', e.message);
    res.status(500).json({ ok: false, error: '打包下载失败' });
  }
});

// 删除项目（登录 + 本人）
app.delete('/api/games/:id', requireAuth, (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const isOwner = project.userId === req.user.id;
  const isOwnerless = !project.userId;
  if (!isOwner && !isOwnerless) {
    return res.status(403).json({ ok: false, error: '只能删除自己上传的项目' });
  }

  // 一行删除：game_versions / stars / comments 由外键级联清理
  deleteGame(project.id);

  try {
    const hasCloud = (project.versions || []).some((v) => versionInCloud(v));
    if (hasCloud && objectStorage.enabled) {
      // 对象存储里整个 games/<id>/ 一起清掉（含所有版本与 zip 原件）
      objectStorage
        .removeGame(project.id)
        .catch((e) => console.error('[delete:s3] 清理对象失败:', e.message));
    }
    if (project.type === 'zip' && !hasCloud) {
      rmrf(path.join(UPLOAD_DIR, project.id));
    } else {
      project.versions.forEach((v) => {
        const abs = versionSingleFile(v);
        if (abs && fs.existsSync(abs)) fs.unlinkSync(abs);
      });
    }
    res.json({ ok: true, deleted: project.id });
  } catch (e) {
    console.error('[delete] 失败:', e.message);
    res.status(500).json({ ok: false, error: '删除失败' });
  }
});

// ==================== 在线编辑文件 ====================
const MAX_EDIT_BYTES = 2 * 1024 * 1024; // 单个文件最多 2MB 文本

// 取出可编辑的项目 + 版本；不满足条件时直接写响应并返回 null
function editableTarget(req, res) {
  const project = getGame(req.params.id);
  if (!project) {
    res.status(404).json({ ok: false, error: '项目不存在' });
    return null;
  }
  if (project.userId && project.userId !== req.user.id) {
    res.status(403).json({ ok: false, error: '只能修改自己上传的项目' });
    return null;
  }

  const versionParam = req.query.v || (req.body && req.body.version) || '';
  const version = pickVersion(project, versionParam);
  if (!version) {
    res.status(404).json({ ok: false, error: '版本不存在' });
    return null;
  }
  if (!versionExists(project, version)) {
    res.status(404).json({ ok: false, error: '版本文件已丢失' });
    return null;
  }
  return { project, version };
}

// 归一化用户传来的相对路径，挡住 ../、绝对路径、隐藏文件
function normalizeEditPath(raw) {
  const p = String(raw || '').trim().replace(/\\/g, '/');
  if (!p) return { error: '缺少 path 参数' };
  if (p.includes('\0')) return { error: '非法路径' };
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return { error: '路径必须是相对路径' };
  if (p.endsWith('/')) return { error: 'path 必须指向文件' };
  if (p.length > 200) return { error: '路径过长' };
  if (isJunkPath(p)) return { error: '不允许操作隐藏文件' };
  const basename = p.split('/').pop();
  if (!/^[\w\u4e00-\u9fa5.\- ()]+$/.test(basename)) {
    return { error: '文件名含有不支持的字符' };
  }
  if (basename.length > 80) return { error: '文件名过长' };
  return { path: p };
}

// 相对路径 → 磁盘绝对路径（safeJoin 负责最后的越界校验）
function editableAbsPath(project, version, relPath) {
  if (project.type === 'single') {
    if (relPath !== 'index.html') {
      throw Object.assign(new Error('单文件项目只有 index.html 可编辑'), { status: 400 });
    }
    return versionSingleFile(version);
  }
  return safeJoin(versionRoot(project, version), relPath);
}

function dirFileCount(dir) {
  let count = 0;
  let bytes = 0;
  (function walk(current) {
    let items = [];
    try {
      items = fs.readdirSync(current, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const item of items) {
      if (isJunkPath(item.name)) continue;
      const full = path.join(current, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile()) {
        count += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch (e) {
          /* 忽略单个文件 stat 失败 */
        }
      }
    }
  })(dir);
  return { count, bytes };
}

// 文件变动后同步版本元数据（入口、文件数、大小），当前版本再同步到项目上
function refreshVersionMeta(project, version) {
  if (project.type === 'single') {
    const abs = versionSingleFile(version);
    const exists = abs && fs.existsSync(abs);
    version.fileCount = exists ? 1 : 0;
    version.size = exists ? fs.statSync(abs).size : 0;
    if (version.version === project.currentVersion) {
      project.fileCount = version.fileCount;
      project.size = version.size;
    }
    return;
  }

  const dir = versionRoot(project, version);
  if (!dir || !fs.existsSync(dir)) return;

  const stats = dirFileCount(dir);
  version.fileCount = stats.count;
  version.size = stats.bytes;

  // 原入口被删掉或还没识别出来时，重新找一个
  const entryAbs = version.entry ? path.join(dir, version.entry) : '';
  if (!entryAbs || !fs.existsSync(entryAbs)) {
    version.entry = detectEntry(dir);
  }

  if (version.version === project.currentVersion) {
    project.entry = version.entry;
    project.fileCount = version.fileCount;
    project.size = version.size;
  }
}

// 云端文件编辑：直接改对象 + 同步 manifest，和本地分支返回一致的字段
async function cloudEdit(req, res, project, version, action, relPath, content) {
  const manifest = parseManifest(version);
  const idx = manifest.findIndex((f) => f.path === relPath);
  const key = objectStorage.fileKey(project.id, version.version, relPath);
  const bytes = Buffer.byteLength(content || '', 'utf8');

  try {
    if (action === 'put') {
      if (idx < 0) {
        return res.status(404).json({ ok: false, error: '文件不存在，想新建请用新建文件' });
      }
      await objectStorage.putBuffer(key, Buffer.from(content, 'utf8'), {
        contentType: objectStorage.contentTypeOf(relPath),
        cacheControl: 'public, max-age=60'
      });
      manifest[idx].size = bytes;
    } else if (action === 'create') {
      if (idx >= 0) {
        return res.status(409).json({ ok: false, error: '同名文件已存在' });
      }
      await objectStorage.putBuffer(key, Buffer.alloc(0), {
        contentType: objectStorage.contentTypeOf(relPath),
        cacheControl: 'public, max-age=60'
      });
      manifest.push({ path: relPath, size: 0 });
      manifest.sort((a, b) => a.path.localeCompare(b.path));
    } else if (action === 'delete') {
      if (idx < 0) {
        return res.status(404).json({ ok: false, error: '文件不存在' });
      }
      await objectStorage.remove(key);
      manifest.splice(idx, 1);
    }

    refreshVersionStats(version, manifest);
    if (version.version === project.currentVersion) {
      project.entry = version.entry;
      project.fileCount = version.fileCount;
      project.size = version.size;
    }
    project.updatedAt = new Date().toISOString();
    saveGame(project);

    if (action === 'delete') {
      return res.json({
        ok: true,
        deleted: relPath,
        version: version.version,
        entry: version.entry || '',
        storage: 's3'
      });
    }
    return res.json({
      ok: true,
      path: relPath,
      version: version.version,
      bytes: action === 'create' ? 0 : bytes,
      entry: version.entry || '',
      savedAt: action === 'put' ? project.updatedAt : undefined,
      storage: 's3'
    });
  } catch (e) {
    console.error('[file:' + action + ':s3] 失败:', e.message);
    if (!res.headersSent) {
      res.status(e.status || 500).json({ ok: false, error: e.message || '操作失败' });
    }
  }
}

// PUT：保存文件内容（文件必须已存在）
app.put('/api/games/:id/file', requireAuth, (req, res) => {
  const target = editableTarget(req, res);
  if (!target) return;
  const { project, version } = target;

  const normalized = normalizeEditPath(req.body.path);
  if (normalized.error) return res.status(400).json({ ok: false, error: normalized.error });

  if (typeof req.body.content !== 'string') {
    return res.status(400).json({ ok: false, error: 'content 必须是字符串' });
  }
  if (Buffer.byteLength(req.body.content, 'utf8') > MAX_EDIT_BYTES) {
    return res.status(400).json({ ok: false, error: '文件内容超过 2MB 限制' });
  }

  if (versionInCloud(version)) {
    return cloudEdit(req, res, project, version, 'put', normalized.path, req.body.content);
  }

  try {
    const abs = editableAbsPath(project, version, normalized.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return res.status(404).json({ ok: false, error: '文件不存在，想新建请用新建文件' });
    }
    fs.writeFileSync(abs, req.body.content, 'utf8');

    refreshVersionMeta(project, version);
    project.updatedAt = new Date().toISOString();
    saveGame(project);

    res.json({
      ok: true,
      path: normalized.path,
      version: version.version,
      bytes: Buffer.byteLength(req.body.content, 'utf8'),
      entry: version.entry || '',
      savedAt: project.updatedAt
    });
  } catch (e) {
    console.error('[file put] 失败:', e.message);
    res.status(e.status || 500).json({ ok: false, error: e.message || '保存失败' });
  }
});

// POST：新建空文件（支持 a/b/c.js 这种带子目录的路径）
app.post('/api/games/:id/file', requireAuth, (req, res) => {
  const target = editableTarget(req, res);
  if (!target) return;
  const { project, version } = target;

  const normalized = normalizeEditPath(req.body.path);
  if (normalized.error) return res.status(400).json({ ok: false, error: normalized.error });

  if (versionInCloud(version)) {
    return cloudEdit(req, res, project, version, 'create', normalized.path, '');
  }

  try {
    const abs = editableAbsPath(project, version, normalized.path);
    if (fs.existsSync(abs)) {
      return res.status(409).json({ ok: false, error: '同名文件已存在' });
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '', 'utf8');

    refreshVersionMeta(project, version);
    project.updatedAt = new Date().toISOString();
    saveGame(project);

    res.json({
      ok: true,
      path: normalized.path,
      version: version.version,
      entry: version.entry || ''
    });
  } catch (e) {
    console.error('[file create] 失败:', e.message);
    res.status(e.status || 500).json({ ok: false, error: e.message || '新建失败' });
  }
});

// DELETE：删除文件
app.delete('/api/games/:id/file', requireAuth, (req, res) => {
  const target = editableTarget(req, res);
  if (!target) return;
  const { project, version } = target;

  const rawPath = req.body ? req.body.path : req.query.path;
  const normalized = normalizeEditPath(rawPath);
  if (normalized.error) return res.status(400).json({ ok: false, error: normalized.error });

  if (versionInCloud(version)) {
    return cloudEdit(req, res, project, version, 'delete', normalized.path, '');
  }

  try {
    const abs = editableAbsPath(project, version, normalized.path);
    if (!fs.existsSync(abs)) {
      return res.status(404).json({ ok: false, error: '文件不存在' });
    }
    if (fs.statSync(abs).isDirectory()) {
      return res.status(400).json({ ok: false, error: '这里只能删文件，不能删目录' });
    }
    fs.unlinkSync(abs);

    refreshVersionMeta(project, version);
    project.updatedAt = new Date().toISOString();
    saveGame(project);

    res.json({
      ok: true,
      deleted: normalized.path,
      version: version.version,
      entry: version.entry || ''
    });
  } catch (e) {
    console.error('[file delete] 失败:', e.message);
    res.status(e.status || 500).json({ ok: false, error: e.message || '删除失败' });
  }
});

// ==================== 页面 ====================
app.get('/', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'index.html'))
);
app.get('/auth', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'auth.html'))
);
app.get('/my-games', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'my-games.html'))
);
app.get('/stars', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'stars.html'))
);
app.get('/settings', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'settings.html'))
);
app.get('/api-docs', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'api-docs.html'))
);
app.get('/ai-create', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'ai-create.html'))
);

// 用户主页 /u/<username>
app.get('/u/:username', (req, res) =>
  res.sendFile(path.join(ROOT, 'public', 'user.html'))
);

app.get('/g/:id', (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).send('项目不存在');
  res.sendFile(path.join(ROOT, 'public', 'game.html'));
});

app.get('/g/:id/blob/*', (req, res) => {
  const project = getGame(req.params.id);
  if (!project) return res.status(404).send('项目不存在');
  res.sendFile(path.join(ROOT, 'public', 'code.html'));
});

// ---------- 注入联机大厅：让任何上传的游戏都能用实时聊天 / 在线人数 ----------
// 只在「入口 HTML」注入，CSS/JS/图片原样直出；S3 模式是 302 到 CDN，注入不了（见 README）
const PLAY_LOBBY = String(process.env.PLAY_LOBBY || '1') !== '0';
const MAX_INJECT_BYTES = 4 * 1024 * 1024;

function lobbyBootstrap(project, version) {
  const cfg = JSON.stringify({
    gameId: project.id,
    gameName: project.name,
    version: version.version,
    entry: version.entry || 'index.html'
  });
  return (
    '<script>window.__GAMEHUB__=' + cfg + ';</script>' +
    '<script src="/sdk/gamehub-sdk.js"></script>' +
    '<script src="/sdk/play-lobby.js" defer></script>'
  );
}

function sendGameHtml(res, abs, project, version) {
  if (!PLAY_LOBBY) {
    res.type('html');
    return res.sendFile(abs);
  }
  let html;
  try {
    const stat = fs.statSync(abs);
    if (stat.size > MAX_INJECT_BYTES) {
      res.type('html');
      return res.sendFile(abs);
    }
    html = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    return res.status(404).send('文件不存在');
  }
  const inject = lobbyBootstrap(project, version);
  const idx = html.toLowerCase().lastIndexOf('</body>');
  const out = idx === -1 ? html + inject : html.slice(0, idx) + inject + html.slice(idx);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  return res.status(200).send(out);
}

// ==================== 在线预览 ====================
// /play/<id>/            当前版本入口
// /play/<id>/v/<n>/      指定版本入口
// /play/<id>/<path>      当前版本内的其它静态文件
// /play/<id>/v/<n>/<p>   指定版本内的其它静态文件
// 游戏预览统一安全头：CSP 限制能加载什么，同时禁止被嗅探
app.use('/play', (req, res, next) => {
  res.setHeader('Content-Security-Policy', PLAY_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // 独立播放域名时，允许主站跨域嵌入
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

app.use('/play', async (req, res) => {
  const raw = decodeURIComponent(req.path || '/');
  const segments = raw.split('/').filter(Boolean);
  if (!segments.length) return res.status(404).send('项目不存在');

  const id = segments[0];
  let rest = segments.slice(1);

  const project = getGame(id);
  if (!project) return res.status(404).send('项目不存在');

  let version;
  let versionFromPath = false;
  if (rest[0] === 'v' && /^\d+$/.test(rest[1] || '')) {
    version = pickVersion(project, rest[1]);
    versionFromPath = true;
    rest = rest.slice(2);
  } else {
    version = pickVersion(project, null);
  }
  if (!version) return res.status(404).send('版本不存在');

  const bump = () => {
    try {
      bumpPlays(id); // UPDATE games SET plays = plays + 1，原子累加
    } catch (e) {
      console.error('[play] 写回游玩次数失败:', e.message);
    }
  };

  // ---------- 云端版本：直接 302 到对象存储 / CDN ----------
  if (versionInCloud(version)) {
    const rel = rest.join('/');
    if (!rel && !raw.endsWith('/')) {
      const prefix = '/play/' + encodeURIComponent(id) +
        (versionFromPath ? '/v/' + version.version : '') + '/';
      return res.redirect(301, prefix);
    }
    if (project.type === 'single' && rel && rel !== 'index.html') {
      return res.status(404).send('文件不存在');
    }
    const target = rel || version.entry || 'index.html';
    if (target.split('/').some((seg) => seg === '..')) {
      return res.status(400).send('非法路径');
    }
    const key = objectStorage.fileKey(project.id, version.version, target);
    try {
      const info = await objectStorage.head(key);
      if (!info.exists) return res.status(404).send('文件不存在');
      if (!rel && !versionFromPath) bump();
      // 公共读 / CDN 域名直接 302；私有桶则给一个有时效的签名地址
      const url = objectStorage.config().publicBase
        ? objectStorage.publicUrl(key)
        : await objectStorage.signedUrl(key);
      res.setHeader('Cache-Control', 'no-store'); // 代码随时可能改，别让浏览器缓存跳转
      return res.redirect(302, url);
    } catch (e) {
      console.error('[play:s3] 失败:', e.message);
      return res.status(502).send('对象存储不可用');
    }
  }

  // 单文件项目
  if (project.type === 'single') {
    if (rest.length) return res.status(404).send('文件不存在');
    const abs = versionSingleFile(version);
    if (!abs || !fs.existsSync(abs)) return res.status(404).send('文件已丢失');
    if (!versionFromPath) bump();
    return sendGameHtml(res, abs, project, version);
  }

  const dir = versionRoot(project, version);
  if (!dir || !fs.existsSync(dir)) return res.status(404).send('版本目录不存在');

  const sub = rest.join('/');
  if (!sub && !raw.endsWith('/')) {
    const prefix = '/play/' + encodeURIComponent(id) +
      (versionFromPath ? '/v/' + version.version : '') + '/';
    return res.redirect(301, prefix);
  }

  let abs;
  try {
    abs = safeJoin(dir, sub || version.entry || 'index.html');
  } catch (e) {
    return res.status(400).send('非法路径');
  }

  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    abs = path.join(abs, 'index.html');
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return res.status(404).send('文件不存在');
  }

  if (!sub && !versionFromPath) bump();
  if (/\.html?$/i.test(abs)) return sendGameHtml(res, abs, project, version);
  res.sendFile(abs);
});

// ==================== SDK：云排行榜 ====================
// 每个玩家在每个游戏里只留最高分；排行榜按 score DESC, updatedAt ASC 取前 N。
const MAX_SCORE = 1e12;
const MAX_CHAT_LEN = 300;
const ROOM_PREFIX = 'game:';

const stmtScoreGet = db.prepare('SELECT * FROM scores WHERE gameId = ? AND userId = ?');
const stmtScoreBest = db.prepare(
  'SELECT * FROM scores WHERE gameId = ? AND userId = ?'
);
const stmtScoreInsert = db.prepare(`
  INSERT INTO scores (id, gameId, userId, username, score, meta, createdAt, updatedAt)
  VALUES (@id, @gameId, @userId, @username, @score, @meta, @createdAt, @updatedAt)
`);
// 只有更高分才覆盖，低分不会把记录改坏
const stmtScoreRaise = db.prepare(`
  UPDATE scores SET score = @score, username = @username, meta = @meta, updatedAt = @updatedAt
  WHERE gameId = @gameId AND userId = @userId AND @score > score
`);
const stmtScoreBoard = db.prepare(`
  SELECT userId, username, score, updatedAt
  FROM scores WHERE gameId = ?
  ORDER BY score DESC, updatedAt ASC
  LIMIT ?
`);
const stmtScoreRank = db.prepare(
  'SELECT COUNT(*) AS n FROM scores WHERE gameId = ? AND (score > ? OR (score = ? AND updatedAt < ?))'
);

function scoreBoard(gameId, limit) {
  return stmtScoreBoard.all(gameId, limit).map((r, i) => ({
    rank: i + 1,
    userId: r.userId,
    username: r.username,
    score: r.score,
    updatedAt: r.updatedAt
  }));
}

function scoreRankOf(gameId, score, updatedAt) {
  const row = stmtScoreRank.get(gameId, score, score, updatedAt || '');
  return Number(row && row.n ? row.n : 0) + 1;
}

function submitScore(user, gameId, rawScore, meta) {
  const score = Math.floor(Number(rawScore));
  const now = new Date().toISOString();
  const existing = stmtScoreGet.get(gameId, user.id);
  if (!existing) {
    stmtScoreInsert.run({
      id: 'sc_' + crypto.randomBytes(8).toString('hex'),
      gameId,
      userId: user.id,
      username: user.username,
      score,
      meta: meta || '',
      createdAt: now,
      updatedAt: now
    });
  } else if (score > existing.score) {
    stmtScoreRaise.run({
      gameId,
      userId: user.id,
      score,
      username: user.username,
      meta: meta || '',
      updatedAt: now
    });
  }
  const best = stmtScoreGet.get(gameId, user.id);
  return {
    ok: true,
    improved: !existing || best.score > existing.score,
    best: best.score,
    previous: existing ? existing.score : null,
    rank: scoreRankOf(gameId, best.score, best.updatedAt),
    updatedAt: best.updatedAt
  };
}

// ---------- 在线人数（REST，给未登录访客与监控用） ----------
function roomOnline(gameId) {
  if (!io) return 0;
  return roomPlayers(ROOM_PREFIX + gameId).length;
}

app.get('/api/games/:id/online', (req, res) => {
  const game = getGame(req.params.id);
  if (!game) return res.status(404).json({ ok: false, error: '项目不存在' });
  const room = ROOM_PREFIX + game.id;
  res.json({ ok: true, gameId: game.id, count: roomOnline(game.id), players: roomPlayers(room).map((p) => p.username) });
});

// ---------- POST /api/sdk/score ----------
app.post('/api/sdk/score', (req, res) => {
  const auth = authenticate(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: '需要登录（Authorization: Bearer <JWT> 或 token <PAT>）' });
  }
  const gameId = String((req.body && req.body.gameId) || '').trim().slice(0, 64);
  const game = getGame(gameId);
  if (!game) return res.status(404).json({ ok: false, error: '项目不存在' });

  const raw = req.body && req.body.score;
  const score = Number(raw);
  if (!Number.isFinite(score) || score < 0 || score > MAX_SCORE) {
    return res.status(400).json({ ok: false, error: 'score 必须是 0 ~ 1e12 之间的数字' });
  }
  let meta = '';
  if (req.body && req.body.meta !== undefined) {
    try {
      meta = JSON.stringify(req.body.meta).slice(0, 500);
    } catch (e) {
      meta = '';
    }
  }

  let result;
  try {
    result = submitScore(auth.user, game.id, score, meta);
  } catch (e) {
    console.error('[sdk] 写排行榜失败:', e.message);
    return res.status(500).json({ ok: false, error: '写入排行榜失败' });
  }

  // 房间里的玩家立刻看到新榜（失败不影响主流程）
  try {
    io.to(ROOM_PREFIX + game.id).emit('leaderboard:update', {
      gameId: game.id,
      top: scoreBoard(game.id, 10)
    });
  } catch (e) {
    /* socket 未就绪 */
  }
  res.json(result);
});

// ---------- GET /api/sdk/leaderboard/:gameId ----------
app.get('/api/sdk/leaderboard/:gameId', (req, res) => {
  const game = getGame(req.params.gameId);
  if (!game) return res.status(404).json({ ok: false, error: '项目不存在' });
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
  const top = scoreBoard(game.id, limit);

  // 带 token 时顺带返回「我的排名」，SDK 面板要用
  let me = null;
  const auth = authenticate(req);
  if (auth) {
    const mine = stmtScoreBest.get(game.id, auth.user.id);
    if (mine) {
      me = {
        rank: scoreRankOf(game.id, mine.score, mine.updatedAt),
        username: mine.username,
        score: mine.score,
        updatedAt: mine.updatedAt
      };
    }
  }
  res.json({ ok: true, gameId: game.id, game: { id: game.id, name: game.name }, total: top.length, top, me });
});

// ---------- GET /api/sdk/me/:gameId ----------
app.get('/api/sdk/me/:gameId', (req, res) => {
  const auth = authenticate(req);
  if (!auth) return res.status(401).json({ ok: false, error: '需要登录' });
  const game = getGame(req.params.gameId);
  if (!game) return res.status(404).json({ ok: false, error: '项目不存在' });
  const mine = stmtScoreBest.get(game.id, auth.user.id);
  if (!mine) return res.json({ ok: true, gameId: game.id, me: null });
  res.json({
    ok: true,
    gameId: game.id,
    me: {
      rank: scoreRankOf(game.id, mine.score, mine.updatedAt),
      score: mine.score,
      updatedAt: mine.updatedAt
    }
  });
});

// 兜底
app.use((req, res) => res.status(404).json({ ok: false, error: '接口不存在' }));

// 统一错误出口：请求体过大、JSON 解析失败等都返回 JSON，别吐一页 HTML
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.type === 'entity.too.large') {
    return res
      .status(413)
      .json({ ok: false, error: '请求体过大，单个文件最多 2MB' });
  }
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ ok: false, error: '请求体不是合法的 JSON' });
  }
  console.error('[server] 未处理错误:', err && err.message);
  res.status((err && err.status) || 500).json({
    ok: false,
    error: (err && err.message) || '服务器内部错误'
  });
});

// 存储配置自检：s3 模式下缺 key 直接启动失败，别等第一个用户上传才炸
try {
  objectStorage.assertReady();
} catch (e) {
  console.error('[storage] 配置错误:', e.message);
  process.exit(1);
}

// ==================== 实时联机大厅（Socket.io） ====================
const httpServer = http.createServer(app);

// 允许的来源：同源永远放行；独立播放域名时把 MAIN_ORIGIN / PLAY_ORIGIN 列进去
function socketOriginAllowed(origin) {
  if (!origin) return true; // 同源 / 非浏览器客户端
  const allowed = [MAIN_ORIGIN, PLAY_ORIGIN].filter(Boolean);
  if (!allowed.length) return true; // 单域名部署，不额外限制
  return allowed.some((o) => origin === o);
}

const io = new SocketServer(httpServer, {
  path: '/socket.io',
  serveClient: true,          // 客户端脚本由 /socket.io/socket.io.js 提供，不必走 CDN
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 64 * 1024, // 聊天消息很小，别让人塞大包
  cors: {
    origin: (origin, cb) => (socketOriginAllowed(origin) ? cb(null, true) : cb(new Error('ORIGIN_NOT_ALLOWED'), false)),
    credentials: false
  }
});

// ---------- 房间工具 ----------
// 同一个人可能在仓库页和站内 iframe 里各开一条连接（甚至多开标签），
// 按用户名去重后才是「在线玩家数」，否则人数会翻倍。
function roomPlayers(room) {
  const ids = io.sockets.adapter.rooms.get(room);
  if (!ids || !ids.size) return [];
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    const s = io.sockets.sockets.get(id);
    if (!s || !s.data || !s.data.user) continue;
    const name = s.data.user.username;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ username: name, since: s.data.since || 0 });
  }
  return out.sort((a, b) => a.since - b.since);
}

function lobbyState(gameId) {
  const room = ROOM_PREFIX + gameId;
  const players = roomPlayers(room);
  return { gameId, count: players.length, players: players.map((p) => p.username) };
}

function broadcastState(gameId) {
  io.to(ROOM_PREFIX + gameId).emit('lobby:state', lobbyState(gameId));
}

// ---------- 鉴权中间件：没 token / token 无效一律拒绝连接 ----------
io.use((socket, next) => {
  const hs = socket.handshake || {};
  const auth = hs.auth || {};
  let raw = '';
  if (typeof auth === 'string') raw = auth;
  else if (auth && auth.token) raw = String(auth.token);
  if (!raw && hs.headers && hs.headers.authorization) {
    const m = String(hs.headers.authorization).match(/^(Bearer|token)\s+(.+)$/i);
    if (m) raw = m[2].trim();
  }
  if (!raw) return next(new Error('AUTH_REQUIRED'));

  let payload;
  try {
    payload = jwt.verify(raw, JWT_SECRET);
  } catch (e) {
    return next(new Error('AUTH_INVALID'));
  }
  const user = findUserById(payload.sub);
  if (!user) return next(new Error('AUTH_INVALID'));

  socket.data.user = publicUser(user);
  socket.data.chatTimes = [];
  socket.data.gameId = '';
  socket.data.since = Date.now();
  return next();
});

io.on('connection', (socket) => {
  const user = socket.data.user;
  socket.emit('lobby:hello', { username: user.username, socketId: socket.id });

  // 加入某个游戏的房间
  socket.on('lobby:join', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const gameId = String((payload && payload.gameId) || '').trim().slice(0, 64);
    const game = getGame(gameId);
    if (!game) return reply({ ok: false, error: '项目不存在' });

    // 一个连接同时只待在一个房间，切游戏时自动退出旧的
    if (socket.data.gameId && socket.data.gameId !== game.id) {
      const oldRoom = ROOM_PREFIX + socket.data.gameId;
      const oldId = socket.data.gameId;
      socket.leave(oldRoom);
      socket.to(oldRoom).emit('lobby:player-leave', { username: user.username, ...lobbyState(oldId) });
      broadcastState(oldId);
    }

    socket.join(ROOM_PREFIX + game.id);
    socket.data.gameId = game.id;
    const state = lobbyState(game.id);
    socket.to(ROOM_PREFIX + game.id).emit('lobby:player-join', { username: user.username, ...state });
    broadcastState(game.id);
    reply({ ok: true, ...state });
  });

  socket.on('lobby:leave', () => {
    const gameId = socket.data.gameId;
    if (!gameId) return;
    const room = ROOM_PREFIX + gameId;
    socket.leave(room);
    socket.data.gameId = '';
    socket.to(room).emit('lobby:player-leave', { username: user.username, ...lobbyState(gameId) });
    broadcastState(gameId);
  });

  // 聊天：限长、限频，纯文本广播
  socket.on('chat:send', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const gameId = socket.data.gameId;
    if (!gameId) return reply({ ok: false, error: '还没进入房间' });

    const text = String((payload && payload.text) || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!text) return reply({ ok: false, error: '消息不能为空' });
    if (text.length > MAX_CHAT_LEN) return reply({ ok: false, error: `消息最多 ${MAX_CHAT_LEN} 字` });

    // 简单限流：5 秒内最多 5 条
    const now = Date.now();
    socket.data.chatTimes = (socket.data.chatTimes || []).filter((t) => now - t < 5000);
    if (socket.data.chatTimes.length >= 5) {
      return reply({ ok: false, error: '发得太快了，稍等一下' });
    }
    socket.data.chatTimes.push(now);

    const message = {
      id: 'm_' + crypto.randomBytes(6).toString('hex'),
      gameId,
      username: user.username,
      text,
      at: new Date().toISOString()
    };
    io.to(ROOM_PREFIX + gameId).emit('chat:message', message);
    reply({ ok: true, message });
  });

  socket.on('disconnect', (reason) => {
    const gameId = socket.data.gameId;
    if (!gameId) return;
    const room = ROOM_PREFIX + gameId;
    socket.to(room).emit('lobby:player-leave', { username: user.username, reason, ...lobbyState(gameId) });
    broadcastState(gameId);
  });
});

httpServer.listen(PORT, () => {
  const st = objectStorage.config();
  console.log(`Mini GameHub v${APP_VERSION} 已启动: http://localhost:${PORT}`);
  console.log(`[data] ${DATA_DIR}（database.db / uploads/）`);
  console.log(
    st.driver === 's3'
      ? `[storage] s3 · bucket=${st.bucket} · endpoint=${st.endpoint}${st.publicBase ? ' · cdn=' + st.publicBase : ''}`
      : '[storage] local · uploads/'
  );
  console.log(`[realtime] socket.io · path=/socket.io · 鉴权=JWT · 大厅注入=${PLAY_LOBBY ? 'on' : 'off'}`);
});
