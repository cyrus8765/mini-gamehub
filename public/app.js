/* Mini GameHub 前端公共脚本：token 管理、带鉴权请求、导航栏、游戏卡片 */

const TOKEN_KEY = 'gamehub_token';

function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

function setToken(token) {
  localStorage.setItem(TOKEN_KEY, token);
}

function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

// 统一请求入口：自动带上 Authorization: Bearer <token>
async function apiFetch(url, options) {
  const opts = Object.assign({}, options);
  opts.headers = Object.assign({}, opts.headers || {});
  const token = getToken();
  if (token) opts.headers['Authorization'] = 'Bearer ' + token;

  const res = await fetch(url, opts);
  if (res.status === 401 && token) {
    // token 失效，清掉本地状态，避免页面一直显示已登录
    clearToken();
  }
  return res;
}

// 读取当前登录用户，未登录返回 null
async function loadMe() {
  if (!getToken()) return null;
  try {
    const res = await apiFetch('/api/auth/me');
    if (!res.ok) return null;
    const data = await res.json();
    return data.ok ? data.user : null;
  } catch (e) {
    return null;
  }
}

function logout() {
  clearToken();
  location.href = '/';
}

// 右上角导航：未登录显示“登录/注册”，已登录显示“欢迎, x / 退出”
function renderNav(container, user) {
  if (!container) return;
  container.innerHTML = '';

  const home = document.createElement('a');
  home.className = 'nav-link';
  home.href = '/';
  home.textContent = '首页';
  container.appendChild(home);

  const aiEntry = document.createElement('a');
  aiEntry.className = 'nav-link';
  aiEntry.href = '/ai-create';
  aiEntry.textContent = 'AI 创建';
  container.appendChild(aiEntry);

  if (user) {
    const mine = document.createElement('a');
    mine.className = 'nav-link';
    mine.href = '/my-games';
    mine.textContent = '我的游戏';
    container.appendChild(mine);

    const favs = document.createElement('a');
    favs.className = 'nav-link';
    favs.href = '/stars';
    favs.textContent = '我的收藏';
    container.appendChild(favs);

    const settings = document.createElement('a');
    settings.className = 'nav-link';
    settings.href = '/settings';
    settings.textContent = '设置';
    container.appendChild(settings);

    const hello = document.createElement('span');
    hello.className = 'nav-user';
    hello.textContent = '欢迎, ' + user.username;
    container.appendChild(hello);

    const out = document.createElement('button');
    out.className = 'nav-btn';
    out.type = 'button';
    out.textContent = '退出';
    out.addEventListener('click', logout);
    container.appendChild(out);
  } else {
    const login = document.createElement('a');
    login.className = 'nav-btn nav-btn-primary';
    login.href = '/auth';
    login.textContent = '登录 / 注册';
    container.appendChild(login);
  }
}

// 用户名 → 用户主页地址
function userUrl(username) {
  return '/u/' + encodeURIComponent(String(username || '').trim());
}

// 用户名 → 头像首字母（中文取首字，英文转大写）
function userInitial(username) {
  const name = String(username || '').trim();
  return name ? name.charAt(0).toUpperCase() : '?';
}

// 作者行：默认是纯文本，传 link=true 且作者有效时渲染成主页链接
function buildAuthorLine(username, options) {
  const opts = options || {};
  const row = document.createElement('div');
  row.className = 'game-author';
  const name = String(username || '').trim();

  if (opts.link !== false && name && name !== '匿名') {
    row.appendChild(document.createTextNode('作者：'));
    const a = document.createElement('a');
    a.className = 'author-link';
    a.href = userUrl(name);
    a.textContent = name;
    row.appendChild(a);
  } else {
    row.textContent = '作者：' + (name || '匿名');
  }
  return row;
}

function formatSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

// 游戏卡片：封面 / 名称 / 作者 / 游玩次数 / 查看，自己的游戏额外有删除
function buildGameCard(game, options) {
  const opts = options || {};
  const currentUser = opts.currentUser || null;

  const card = document.createElement('div');
  card.className = 'game-card';

  const cover = document.createElement('div');
  cover.className = 'cover';
  const letter = document.createElement('span');
  letter.className = 'letter';
  letter.textContent = (game.name || '?').trim().charAt(0) || '?';
  cover.appendChild(letter);
  if (game.cover) {
    const img = document.createElement('img');
    img.alt = game.name;
    img.loading = 'lazy';
    img.src = game.cover;
    img.onload = function () { letter.style.display = 'none'; };
    img.onerror = function () { img.remove(); };
    cover.appendChild(img);
  }

  const body = document.createElement('div');
  body.className = 'game-body';

  const title = document.createElement('h3');
  title.className = 'game-title';
  title.textContent = game.name;

  const author = buildAuthorLine(game.author);

  const badge = document.createElement('div');
  badge.className = 'game-badge';
  if (game.isZip) {
    badge.textContent =
      'v' + (game.currentVersion || 1) + ' · ' + (game.fileCount || 0) + ' 个文件';
  } else {
    badge.textContent = '单文件 · v' + (game.currentVersion || 1);
  }

  const foot = document.createElement('div');
  foot.className = 'game-foot';

  const plays = document.createElement('span');
  plays.className = 'plays';
  plays.textContent = '▶ ' + game.plays + ' 次';

  const stars = document.createElement('span');
  stars.className = 'stars-count';
  stars.textContent = '⭐ ' + (game.starCount || 0);
  if (game.starred) stars.classList.add('starred');
  stars.title = game.starred ? '你已 Star' : 'Star 数';

  const view = document.createElement('a');
  view.className = 'view';
  view.href = '/g/' + encodeURIComponent(game.id);
  view.textContent = '查看';

  foot.appendChild(plays);
  foot.appendChild(stars);
  foot.appendChild(view);

  body.appendChild(title);
  body.appendChild(badge);
  body.appendChild(author);
  body.appendChild(foot);

  const owned =
    currentUser && (game.userId === currentUser.id || !game.userId);
  if (owned) {
    const delBtn = document.createElement('button');
    delBtn.className = 'del';
    delBtn.type = 'button';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', function () {
      deleteGame(game, opts.onDeleted);
    });
    body.appendChild(delBtn);

    const newVer = document.createElement('a');
    newVer.className = 'game-newver';
    newVer.href = '/?update=' + encodeURIComponent(game.id);
    newVer.textContent = '发布新版本';
    body.appendChild(newVer);

    const meta = document.createElement('div');
    meta.className = 'game-size';
    meta.textContent = formatSize(game.size);
    body.appendChild(meta);
  }

  card.appendChild(cover);
  card.appendChild(body);
  return card;
}

async function deleteGame(game, done) {
  if (!confirm('确定删除《' + game.name + '》吗？文件会一起删掉。')) return;
  try {
    const res = await apiFetch('/api/games/' + encodeURIComponent(game.id), {
      method: 'DELETE'
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '删除失败');
    if (typeof done === 'function') done(game);
  } catch (e) {
    alert('删除失败：' + e.message);
  }
}
