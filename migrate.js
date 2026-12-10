#!/usr/bin/env node
/**
 * 老数据迁移脚本：data.json / users.json → database.db (SQLite)
 *
 * 用法：
 *   node migrate.js            # 增量导入（已存在的记录跳过，可重复执行）
 *   node migrate.js --replace  # 先清空 5 张表，再全量导入（危险，仅首次迁移用）
 *   node migrate.js --dry      # 只统计不写入
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, 'data.json');
const USERS_FILE = path.join(ROOT, 'users.json');
const DB_FILE = path.join(ROOT, 'database.db');

const args = process.argv.slice(2);
const REPLACE = args.includes('--replace');
const DRY = args.includes('--dry');
const DB_TARGET = process.env.DB_FILE || DB_FILE;

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    console.warn(`[warn] 读取 ${path.basename(file)} 失败（按空处理）:`, e.message);
    return fallback;
  }
}

// ---------- 归一化（跟 server.js 保持一致的最小口径） ----------
function normalizeVersion(v) {
  return {
    version: Number(v.version) || 1,
    dir: String(v.dir || ''),
    file: String(v.file || ''),
    entry: String(v.entry || ''),
    size: Number(v.size) || 0,
    fileCount: Number(v.fileCount) || 0,
    createdAt: v.createdAt || new Date().toISOString()
  };
}

function normalizeProject(g) {
  const type = g.type === 'zip' || (g.isZip === true && !!g.dir) ? 'zip' : 'single';
  let versions = Array.isArray(g.versions) ? g.versions.map(normalizeVersion) : [];
  if (!versions.length) {
    versions = [
      normalizeVersion({
        version: 1,
        dir: type === 'zip' ? String(g.dir || g.id || '') : '',
        file: type === 'single' ? String(g.file || '') : '',
        entry: g.entry || '',
        size: g.size,
        fileCount: g.fileCount,
        createdAt: g.createdAt
      })
    ];
  }
  versions.sort((a, b) => a.version - b.version);
  const maxVersion = versions[versions.length - 1].version;
  const currentVersion = Number(g.currentVersion) || maxVersion;
  const current = versions.find((v) => v.version === currentVersion) || versions[versions.length - 1];
  const tags = Array.isArray(g.tags) ? g.tags.filter(Boolean).map(String) : [];

  return {
    id: String(g.id || ''),
    name: String(g.name || '未命名项目'),
    description: String(g.description || ''),
    cover: String(g.cover || ''),
    tags,
    type,
    userId: String(g.userId || ''),
    author: String(g.author || '匿名'),
    plays: Number(g.plays) > 0 ? Math.floor(Number(g.plays)) : 0,
    entry: current.entry || '',
    size: current.size || Number(g.size) || 0,
    fileCount: current.fileCount || Number(g.fileCount) || 0,
    currentVersion: current.version,
    versions,
    createdAt: g.createdAt || new Date().toISOString(),
    updatedAt: g.updatedAt || g.createdAt || new Date().toISOString()
  };
}

// ---------- 读老数据 ----------
const rawUsers = readJson(USERS_FILE, []);
const rawData = readJson(DATA_FILE, []);

const users = (Array.isArray(rawUsers) ? rawUsers : [])
  .map((u) => ({
    id: String(u.id || ''),
    username: String(u.username || '').trim(),
    password: String(u.passwordHash || u.password || ''),
    createdAt: u.createdAt || new Date().toISOString()
  }))
  .filter((u) => u.id && u.username && u.password);

let gamesRaw;
let starsRaw;
let commentsRaw;
if (Array.isArray(rawData)) {
  gamesRaw = rawData;
  starsRaw = [];
  commentsRaw = [];
} else {
  gamesRaw = Array.isArray(rawData.games) ? rawData.games : [];
  starsRaw = Array.isArray(rawData.stars) ? rawData.stars : [];
  commentsRaw = Array.isArray(rawData.comments) ? rawData.comments : [];
}

const games = gamesRaw
  .map(normalizeProject)
  .filter((g) => g.id && g.versions.length);

const stars = starsRaw
  .map((s) => ({
    userId: String(s.userId || ''),
    gameId: String(s.gameId || ''),
    createdAt: s.createdAt || new Date().toISOString()
  }))
  .filter((s) => s.userId && s.gameId);

const comments = commentsRaw
  .map((c) => ({
    id: String(c.id || ''),
    gameId: String(c.gameId || ''),
    userId: String(c.userId || ''),
    username: String(c.username || '匿名'),
    content: String(c.content || ''),
    createdAt: c.createdAt || new Date().toISOString()
  }))
  .filter((c) => c.id && c.gameId);

console.log(
  `[read] users=${users.length} games=${games.length} stars=${stars.length} comments=${comments.length}`
);

if (DRY) {
  console.log('[dry] 只统计，未写入数据库');
  process.exit(0);
}

// ---------- 建库建表 ----------
const db = new Database(DB_TARGET);
db.pragma('journal_mode = WAL');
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
`);

const stUserId = db.prepare(
  'INSERT OR IGNORE INTO users (id, username, password, createdAt) VALUES (?, ?, ?, ?)'
);
const stGame = db.prepare(`
  INSERT OR IGNORE INTO games
    (id, name, description, cover, tags, type, userId, author, plays,
     entry, size, fileCount, currentVersion, createdAt, updatedAt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stVersion = db.prepare(`
  INSERT OR IGNORE INTO game_versions
    (gameId, version, entry, dir, file, size, fileCount, createdAt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const stStar = db.prepare(
  'INSERT OR IGNORE INTO stars (userId, gameId, createdAt) VALUES (?, ?, ?)'
);
const stComment = db.prepare(`
  INSERT OR IGNORE INTO comments (id, gameId, userId, username, content, createdAt)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const run = db.transaction(() => {
  if (REPLACE) {
    db.exec('DELETE FROM comments; DELETE FROM stars; DELETE FROM game_versions; DELETE FROM games; DELETE FROM users;');
    console.log('[replace] 已清空 5 张表');
  }

  let n = 0;
  for (const u of users) n += stUserId.run(u.id, u.username, u.password, u.createdAt).changes;
  console.log(`[users] 新增 ${n}`);

  let g = 0;
  let v = 0;
  for (const game of games) {
    g += stGame.run(
      game.id,
      game.name,
      game.description,
      game.cover,
      game.tags.join(','),
      game.type,
      game.userId,
      game.author,
      game.plays,
      game.entry,
      game.size,
      game.fileCount,
      game.currentVersion,
      game.createdAt,
      game.updatedAt
    ).changes;
    for (const ver of game.versions) {
      v += stVersion.run(
        game.id,
        ver.version,
        ver.entry,
        ver.dir,
        ver.file,
        ver.size,
        ver.fileCount,
        ver.createdAt
      ).changes;
    }
  }
  console.log(`[games] 新增 ${g}，版本 ${v}`);

  let s = 0;
  for (const star of stars) s += stStar.run(star.userId, star.gameId, star.createdAt).changes;
  console.log(`[stars] 新增 ${s}`);

  let c = 0;
  for (const cm of comments) c += stComment.run(cm.id, cm.gameId, cm.userId, cm.username, cm.content, cm.createdAt).changes;
  console.log(`[comments] 新增 ${c}`);
});

run();

const total = (sql) => db.prepare(sql).get().c;
console.log(
  `[done] database.db 现有：users=${total('SELECT COUNT(*) c FROM users')} ` +
    `games=${total('SELECT COUNT(*) c FROM games')} ` +
    `versions=${total('SELECT COUNT(*) c FROM game_versions')} ` +
    `stars=${total('SELECT COUNT(*) c FROM stars')} ` +
    `comments=${total('SELECT COUNT(*) c FROM comments')}`
);
console.log(`[path] ${DB_TARGET}`);
db.close();
