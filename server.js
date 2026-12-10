const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { marked } = require('marked');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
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
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const TMP_DIR = path.join(UPLOAD_DIR, '_tmp');
const DATA_FILE = path.join(ROOT, 'data.json');
const USERS_FILE = path.join(ROOT, 'users.json');
const SECRET_FILE = path.join(ROOT, '.jwt-secret');

const TOKEN_TTL = '7d';
const BCRYPT_ROUNDS = 10;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 上传包最大 50MB
const MAX_UNZIP_BYTES = 300 * 1024 * 1024; // 单次解压总量上限
const MAX_UNZIP_FILES = 3000;
const MAX_BLOB_BYTES = 1024 * 1024;
const JUNK_NAMES = new Set(['__MACOSX', '.DS_Store', 'Thumbs.db', 'desktop.ini']);

// ---------- 目录与文件初始化 ----------
for (const dir of [UPLOAD_DIR, TMP_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
for (const file of [DATA_FILE, USERS_FILE]) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, '[]', 'utf8');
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

// ---------- 通用 JSON ----------
function readJsonList(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.error(`[${path.basename(file)}] 解析失败，按空列表处理:`, e.message);
    return [];
  }
}
function writeJsonList(file, list) {
  fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
}

// ---------- 路径安全 ----------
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
  return {
    version: Number(v.version) || 1,
    dir: String(v.dir || ''), // zip 版本：相对 uploads/ 的目录（如 <id>/v2）
    file: String(v.file || ''), // 单文件版本：uploads/ 下的文件名
    entry: String(v.entry || ''),
    size: Number(v.size) || 0,
    fileCount: Number(v.fileCount) || 0,
    createdAt: v.createdAt || ''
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

// ---------- 数据仓库：{ games, stars, comments } ----------
// 兼容历史格式：老 data.json 是纯数组，读到后自动升级成对象结构
function normalizeStar(s) {
  return { userId: String(s.userId || ''), gameId: String(s.gameId || '') };
}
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

function readStore() {
  let parsed;
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8').trim();
    parsed = raw ? JSON.parse(raw) : [];
  } catch (e) {
    console.error('[data.json] 解析失败，按空数据处理:', e.message);
    parsed = [];
  }

  if (Array.isArray(parsed)) {
    return { games: parsed.map(normalizeProject), stars: [], comments: [] };
  }
  return {
    games: (Array.isArray(parsed.games) ? parsed.games : []).map(normalizeProject),
    stars: (Array.isArray(parsed.stars) ? parsed.stars : [])
      .map(normalizeStar)
      .filter((s) => s.userId && s.gameId),
    comments: (Array.isArray(parsed.comments) ? parsed.comments : [])
      .map(normalizeComment)
      .filter((c) => c.id && c.gameId)
  };
}

// 同步读写 + 单文件落盘，简单可靠；写之前重新读一次，避免覆盖别的改动
function writeStore(store) {
  writeJsonList(DATA_FILE, {
    games: store.games,
    stars: store.stars,
    comments: store.comments
  });
}

function readProjects() {
  return readStore().games;
}
function writeProjects(list) {
  const store = readStore();
  store.games = list;
  writeStore(store);
}

function countStars(stars, gameId) {
  return stars.reduce((n, s) => (s.gameId === gameId ? n + 1 : n), 0);
}
function countComments(comments, gameId) {
  return comments.reduce((n, c) => (c.gameId === gameId ? n + 1 : n), 0);
}

function normalizeUser(u) {
  return {
    id: String(u.id || ''),
    username: String(u.username || ''),
    passwordHash: String(u.passwordHash || ''),
    createdAt: u.createdAt || ''
  };
}
function readUsers() {
  return readJsonList(USERS_FILE).map(normalizeUser);
}
function writeUsers(list) {
  writeJsonList(USERS_FILE, list);
}
function publicUser(u) {
  return { id: u.id, username: u.username, createdAt: u.createdAt };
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
function viewWithSocial(g, store, userId) {
  return projectView(g, {
    starCount: countStars(store.stars, g.id),
    commentCount: countComments(store.comments, g.id),
    starred: !!userId && store.stars.some((s) => s.gameId === g.id && s.userId === userId)
  });
}

// 可选登录：带了有效 token 就挂 req.user，没带也不拦
function optionalAuth(req, res, next) {
  const token = readToken(req);
  if (!token) return next();
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = readUsers().find((u) => u.id === payload.sub);
    if (user) req.user = publicUser(user);
  } catch (e) {
    /* token 无效就当游客 */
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
function readToken(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}
function requireAuth(req, res, next) {
  const token = readToken(req);
  if (!token) return res.status(401).json({ ok: false, error: '请先登录' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = readUsers().find((u) => u.id === payload.sub);
    if (!user) {
      return res
        .status(401)
        .json({ ok: false, error: '账号不存在或已失效，请重新登录' });
    }
    req.user = publicUser(user);
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: '登录已过期，请重新登录' });
  }
}

// ---------- 上传 ----------
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, TMP_DIR),
  filename: (req, file, cb) => {
    cb(null, 'up_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'));
  }
});

const upload = multer({
  storage,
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
app.use(express.json({ limit: '3mb' })); // 在线编辑单文件最大 2MB，留点余量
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
  res.json({ ok: true, name: 'Mini GameHub', version: APP_VERSION });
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

  const users = readUsers();
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ ok: false, error: '该用户名已被注册' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const user = normalizeUser({
      id: 'u_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
      username,
      passwordHash,
      createdAt: new Date().toISOString()
    });
    users.push(user);
    writeUsers(users);
    res.json({ ok: true, token: signToken(user), user: publicUser(user) });
  } catch (e) {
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

  const user = readUsers().find(
    (u) => u.username.toLowerCase() === username.toLowerCase()
  );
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
        const list = readProjects();
        const index = list.findIndex((g) => g.id === updateId);
        if (index === -1) {
          return res.status(404).json({ ok: false, error: '要更新的项目不存在' });
        }
        const project = list[index];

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
        if (isZipFile) {
          const relDir = path.join(project.id, 'v' + nextVersion);
          const destDir = path.join(UPLOAD_DIR, relDir);
          const stats = await extractZipTo(tmpPath, destDir);
          newVersion = normalizeVersion({
            version: nextVersion,
            dir: relDir,
            entry: detectEntry(destDir),
            size: req.file.size,
            fileCount: stats.fileCount,
            createdAt: new Date().toISOString()
          });
        } else {
          let fileName =
            Date.now() + '-v' + nextVersion + '.html';
          while (fs.existsSync(path.join(UPLOAD_DIR, fileName))) {
            fileName = Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.html';
          }
          fs.renameSync(tmpPath, path.join(UPLOAD_DIR, fileName));
          newVersion = normalizeVersion({
            version: nextVersion,
            file: fileName,
            entry: '',
            size: req.file.size,
            fileCount: 1,
            createdAt: new Date().toISOString()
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

        list[index] = project;
        writeProjects(list);
        return res.json({
          ok: true,
          updated: true,
          version: newVersion.version,
          game: viewWithSocial(normalizeProject(project), readStore(), req.user.id)
        });
      }

      // ---------- 新建项目 ----------
      const id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
      const baseName =
        (req.body.name || '').trim() || path.parse(req.file.originalname).name;

      let project;

      if (isZipFile) {
        const relDir = path.join(id, 'v1');
        const destDir = path.join(UPLOAD_DIR, relDir);
        const stats = await extractZipTo(tmpPath, destDir);
        const entry = detectEntry(destDir);

        project = normalizeProject({
          id,
          type: 'zip',
          isZip: true,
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
              entry,
              size: req.file.size,
              fileCount: stats.fileCount,
              createdAt: new Date().toISOString()
            }
          ],
          currentVersion: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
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

      const list = readProjects();
      list.unshift(project);
      writeProjects(list);
      res.json({
        ok: true,
        updated: false,
        game: viewWithSocial(project, readStore(), req.user.id)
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

// ==================== 列表 / 详情 ====================
app.get('/api/games', optionalAuth, (req, res) => {
  const store = readStore();
  const uid = req.user ? req.user.id : '';
  res.json({ ok: true, games: store.games.map((g) => viewWithSocial(g, store, uid)) });
});

app.get('/api/my-games', requireAuth, (req, res) => {
  const store = readStore();
  const games = store.games
    .filter((g) => g.userId === req.user.id)
    .map((g) => viewWithSocial(g, store, req.user.id));
  res.json({ ok: true, games });
});

// 我 Star 过的项目
app.get('/api/my-stars', requireAuth, (req, res) => {
  const store = readStore();
  const mine = new Set(
    store.stars.filter((s) => s.userId === req.user.id).map((s) => s.gameId)
  );
  const games = store.games
    .filter((g) => mine.has(g.id))
    .map((g) => viewWithSocial(g, store, req.user.id));
  res.json({ ok: true, games });
});

app.get('/api/games/:id', optionalAuth, (req, res) => {
  const store = readStore();
  const project = store.games.find((g) => g.id === req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });
  res.json({
    ok: true,
    game: viewWithSocial(project, store, req.user ? req.user.id : '')
  });
});

// Star / 取消 Star（切换）
app.post('/api/games/:id/star', requireAuth, (req, res) => {
  const store = readStore();
  const project = store.games.find((g) => g.id === req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const index = store.stars.findIndex(
    (s) => s.gameId === project.id && s.userId === req.user.id
  );
  let starred;
  if (index >= 0) {
    store.stars.splice(index, 1);
    starred = false;
  } else {
    store.stars.push({ userId: req.user.id, gameId: project.id });
    starred = true;
  }
  writeStore(store);

  res.json({
    ok: true,
    starred,
    starCount: countStars(store.stars, project.id)
  });
});

// ==================== 评论 ====================
app.get('/api/games/:id/comments', (req, res) => {
  const store = readStore();
  const project = store.games.find((g) => g.id === req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const comments = store.comments
    .filter((c) => c.gameId === project.id)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) // 新的在前
    .map((c) => ({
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

  const store = readStore();
  const project = store.games.find((g) => g.id === req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const comment = normalizeComment({
    id: 'c_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
    gameId: project.id,
    userId: req.user.id,
    username: req.user.username,
    content,
    createdAt: new Date().toISOString()
  });

  store.comments.push(comment);
  writeStore(store);

  res.json({ ok: true, comment, total: countComments(store.comments, project.id) });
});

app.delete('/api/comments/:id', requireAuth, (req, res) => {
  const store = readStore();
  const index = store.comments.findIndex((c) => c.id === req.params.id);
  if (index === -1) return res.status(404).json({ ok: false, error: '评论不存在' });

  const comment = store.comments[index];
  if (comment.userId !== req.user.id) {
    return res.status(403).json({ ok: false, error: '只能删除自己的评论' });
  }

  store.comments.splice(index, 1);
  writeStore(store);
  res.json({
    ok: true,
    deleted: comment.id,
    total: countComments(store.comments, comment.gameId)
  });
});

// 文件树（支持 ?v= 指定版本）
app.get('/api/games/:id/tree', (req, res) => {
  const project = readProjects().find((g) => g.id === req.params.id);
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
app.get('/api/games/:id/blob', (req, res) => {
  const project = readProjects().find((g) => g.id === req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const version = pickVersion(project, req.query.v);
  if (!version) return res.status(404).json({ ok: false, error: '版本不存在' });

  const relPath = String(req.query.path || '');
  if (!relPath) return res.status(400).json({ ok: false, error: '缺少 path 参数' });
  if (isJunkPath(relPath)) return res.status(400).json({ ok: false, error: '非法路径' });

  try {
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
app.get('/api/games/:id/readme', (req, res) => {
  const project = readProjects().find((g) => g.id === req.params.id);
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
    const readme = findReadme(project, version);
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

// 下载指定版本的源码（adm-zip 动态打包）
app.get('/api/games/:id/download', (req, res) => {
  const project = readProjects().find((g) => g.id === req.params.id);
  if (!project) return res.status(404).json({ ok: false, error: '项目不存在' });

  const version = pickVersion(project, req.query.v);
  if (!version) return res.status(404).json({ ok: false, error: '版本不存在' });

  try {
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
  const list = readProjects();
  const index = list.findIndex((g) => g.id === req.params.id);
  if (index === -1) return res.status(404).json({ ok: false, error: '项目不存在' });

  const project = list[index];
  const isOwner = project.userId === req.user.id;
  const isOwnerless = !project.userId;
  if (!isOwner && !isOwnerless) {
    return res.status(403).json({ ok: false, error: '只能删除自己上传的项目' });
  }

  list.splice(index, 1);
  writeProjects(list);

  // 级联清掉这个项目的 Star 和评论
  try {
    const store = readStore();
    store.stars = store.stars.filter((s) => s.gameId !== project.id);
    store.comments = store.comments.filter((c) => c.gameId !== project.id);
    writeStore(store);
  } catch (e) {
    console.error('[delete] 清理社交数据失败:', e.message);
  }

  try {
    if (project.type === 'zip') {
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
  const store = readStore();
  const project = store.games.find((g) => g.id === req.params.id);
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
  return { store, project, version };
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

// PUT：保存文件内容（文件必须已存在）
app.put('/api/games/:id/file', requireAuth, (req, res) => {
  const target = editableTarget(req, res);
  if (!target) return;
  const { store, project, version } = target;

  const normalized = normalizeEditPath(req.body.path);
  if (normalized.error) return res.status(400).json({ ok: false, error: normalized.error });

  if (typeof req.body.content !== 'string') {
    return res.status(400).json({ ok: false, error: 'content 必须是字符串' });
  }
  if (Buffer.byteLength(req.body.content, 'utf8') > MAX_EDIT_BYTES) {
    return res.status(400).json({ ok: false, error: '文件内容超过 2MB 限制' });
  }

  try {
    const abs = editableAbsPath(project, version, normalized.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return res.status(404).json({ ok: false, error: '文件不存在，想新建请用新建文件' });
    }
    fs.writeFileSync(abs, req.body.content, 'utf8');

    refreshVersionMeta(project, version);
    project.updatedAt = new Date().toISOString();
    writeStore(store);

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
  const { store, project, version } = target;

  const normalized = normalizeEditPath(req.body.path);
  if (normalized.error) return res.status(400).json({ ok: false, error: normalized.error });

  try {
    const abs = editableAbsPath(project, version, normalized.path);
    if (fs.existsSync(abs)) {
      return res.status(409).json({ ok: false, error: '同名文件已存在' });
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '', 'utf8');

    refreshVersionMeta(project, version);
    project.updatedAt = new Date().toISOString();
    writeStore(store);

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
  const { store, project, version } = target;

  const rawPath = req.body ? req.body.path : req.query.path;
  const normalized = normalizeEditPath(rawPath);
  if (normalized.error) return res.status(400).json({ ok: false, error: normalized.error });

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
    writeStore(store);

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

app.get('/g/:id', (req, res) => {
  const project = readProjects().find((g) => g.id === req.params.id);
  if (!project) return res.status(404).send('项目不存在');
  res.sendFile(path.join(ROOT, 'public', 'game.html'));
});

app.get('/g/:id/blob/*', (req, res) => {
  const project = readProjects().find((g) => g.id === req.params.id);
  if (!project) return res.status(404).send('项目不存在');
  res.sendFile(path.join(ROOT, 'public', 'code.html'));
});

// ==================== 在线预览 ====================
// /play/<id>/            当前版本入口
// /play/<id>/v/<n>/      指定版本入口
// /play/<id>/<path>      当前版本内的其它静态文件
// /play/<id>/v/<n>/<p>   指定版本内的其它静态文件
app.use('/play', (req, res) => {
  const raw = decodeURIComponent(req.path || '/');
  const segments = raw.split('/').filter(Boolean);
  if (!segments.length) return res.status(404).send('项目不存在');

  const id = segments[0];
  let rest = segments.slice(1);

  const list = readProjects();
  const project = list.find((g) => g.id === id);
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
      const target = list.find((g) => g.id === id);
      target.plays = (target.plays || 0) + 1;
      writeProjects(list);
    } catch (e) {
      console.error('[play] 写回游玩次数失败:', e.message);
    }
  };

  // 单文件项目
  if (project.type === 'single') {
    if (rest.length) return res.status(404).send('文件不存在');
    const abs = versionSingleFile(version);
    if (!abs || !fs.existsSync(abs)) return res.status(404).send('文件已丢失');
    if (!versionFromPath) bump();
    res.type('html');
    return res.sendFile(abs);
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
  res.sendFile(abs);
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

app.listen(PORT, () => {
  console.log(`Mini GameHub v${APP_VERSION} 已启动: http://localhost:${PORT}`);
});
