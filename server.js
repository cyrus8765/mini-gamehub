const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const DATA_FILE = path.join(ROOT, 'data.json');

// ---------- 目录与数据文件初始化 ----------
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '[]', 'utf8');

// ---------- 数据结构（兼容老记录，缺字段给默认值） ----------
function normalizeGame(g) {
  const plays = Number(g.plays);
  let tags = [];
  if (Array.isArray(g.tags)) tags = g.tags.filter(Boolean).map(String);
  return {
    id: String(g.id || ''),
    name: g.name || '未命名游戏',
    description: g.description || '',
    cover: g.cover || '',
    plays: Number.isFinite(plays) && plays > 0 ? Math.floor(plays) : 0,
    author: g.author || '匿名',
    tags,
    file: g.file || '',
    size: Number(g.size) || 0,
    createdAt: g.createdAt || ''
  };
}

function readGames() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8').trim();
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.map(normalizeGame);
  } catch (e) {
    console.error('[data.json] 解析失败，按空列表处理:', e.message);
    return [];
  }
}

function writeGames(list) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2), 'utf8');
}

// "红石, 建筑 、生存" -> ['红石','建筑','生存']，最多 6 个
function parseTags(input) {
  if (!input) return [];
  return String(input)
    .split(/[,，、;；|\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);
}

// ---------- multer：文件名用时间戳.html ----------
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    let base = Date.now();
    // 同一毫秒内多次上传时递增，避免覆盖
    while (fs.existsSync(path.join(UPLOAD_DIR, base + '.html'))) base += 1;
    cb(null, base + '.html');
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 单个文件最大 10MB
  fileFilter: (req, file, cb) => {
    const isHtml =
      path.extname(file.originalname).toLowerCase() === '.html' ||
      file.mimetype === 'text/html';
    if (!isHtml) return cb(new Error('只允许上传 .html 文件'));
    cb(null, true);
  }
});

const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, 'public')));

// ---------- 1. 上传游戏 ----------
app.post('/api/upload', (req, res) => {
  upload.single('game')(req, res, (err) => {
    if (err) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE' ? '文件过大，最大 10MB' : err.message;
      return res.status(400).json({ ok: false, error: msg });
    }
    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: '请选择要上传的游戏文件（字段名 game）'
      });
    }
    const name =
      (req.body.name || '').trim() || path.parse(req.file.originalname).name;

    const game = normalizeGame({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      name,
      description: (req.body.description || '').trim(),
      cover: (req.body.cover || '').trim(),
      plays: 0,
      author: (req.body.author || '').trim(),
      tags: parseTags(req.body.tags),
      file: req.file.filename,
      size: req.file.size,
      createdAt: new Date().toISOString()
    });

    const list = readGames();
    list.unshift(game);
    writeGames(list);
    res.json({ ok: true, game });
  });
});

// ---------- 2. 游戏列表 ----------
app.get('/api/games', (req, res) => {
  res.json({ ok: true, games: readGames() });
});

// ---------- 单个游戏详情（作品页用） ----------
app.get('/api/games/:id', (req, res) => {
  const game = readGames().find((g) => g.id === req.params.id);
  if (!game) return res.status(404).json({ ok: false, error: '游戏不存在' });
  res.json({ ok: true, game });
});

// ---------- 3. 作品页外壳 ----------
app.get('/g/:id', (req, res) => {
  const game = readGames().find((g) => g.id === req.params.id);
  if (!game) return res.status(404).send('游戏不存在');
  res.sendFile(path.join(ROOT, 'public', 'game.html'));
});

// ---------- 4. 在线玩（纯游戏页，每次访问 plays +1） ----------
app.get('/play/:id', (req, res) => {
  const list = readGames();
  const game = list.find((g) => g.id === req.params.id);
  if (!game) return res.status(404).send('游戏不存在');

  const filePath = path.join(UPLOAD_DIR, game.file);
  if (!fs.existsSync(filePath)) return res.status(404).send('游戏文件已丢失');

  // 游玩次数 +1 并写回 data.json
  try {
    game.plays += 1;
    writeGames(list);
  } catch (e) {
    console.error('[play] 写回游玩次数失败:', e.message);
  }

  res.type('html');
  res.sendFile(filePath);
});

// ---------- 5. 删除游戏 ----------
app.delete('/api/games/:id', (req, res) => {
  const list = readGames();
  const index = list.findIndex((g) => g.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ ok: false, error: '游戏不存在' });
  }

  const [game] = list.splice(index, 1);
  writeGames(list);

  const filePath = path.join(UPLOAD_DIR, game.file);
  fs.unlink(filePath, (err) => {
    if (err && err.code !== 'ENOENT') {
      console.error('[delete] 删除文件失败:', err.message);
      return res
        .status(500)
        .json({ ok: false, error: '记录已删除，但文件删除失败' });
    }
    res.json({ ok: true, deleted: game.id });
  });
});

// ---------- 首页 ----------
app.get('/', (req, res) => {
  res.sendFile(path.join(ROOT, 'public', 'index.html'));
});

// ---------- 兜底 ----------
app.use((req, res) => res.status(404).json({ ok: false, error: '接口不存在' }));

app.listen(PORT, () => {
  console.log(`Mini GameHub 已启动: http://localhost:${PORT}`);
});
