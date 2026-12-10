/*!
 * Mini GameHub 联机大厅浮窗 v2.9.0
 * ---------------------------------------------------------------------------
 * 由服务端注入到每个 /play/<id>/ 入口 HTML 里（PLAY_LOBBY=0 可关闭），
 * 游戏作者不需要做任何事就能获得：在线人数 + 实时聊天。
 *
 * 用 Shadow DOM 隔离样式，避免和游戏自身的 CSS 打架；只在右下角占一小块，
 * 收起时是一个胶囊按钮，不会挡住游戏操作。
 */
(function () {
  'use strict';

  if (window.__GAMEHUB_LOBBY__) return; // 防重复注入
  window.__GAMEHUB_LOBBY__ = true;

  var GameHub = window.GameHub;
  if (!GameHub) return;

  var boot = window.__GAMEHUB__ || {};
  var MAX_LEN = 300;
  var messages = [];
  var online = 0;
  var players = [];
  var open = false;
  var connected = false;

  /* ---------------- DOM ---------------- */
  var host = document.createElement('div');
  host.id = 'gamehub-lobby';
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;';
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

  var style = document.createElement('style');
  style.textContent = [
    ':host, * { box-sizing: border-box; }',
    '.pill{display:inline-flex;align-items:center;gap:8px;padding:9px 14px;border-radius:999px;border:0;cursor:pointer;',
    'background:#1f2329;color:#fff;box-shadow:0 6px 18px rgba(0,0,0,.22);font:inherit;}',
    '.pill:hover{background:#2f353d;}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#34c759;box-shadow:0 0 0 3px rgba(52,199,89,.22);}',
    '.dot.off{background:#9aa1ab;box-shadow:none;}',
    '.panel{width:302px;max-width:calc(100vw - 32px);background:#fff;border-radius:14px;overflow:hidden;',
    'box-shadow:0 12px 32px rgba(0,0,0,.26);border:1px solid #e5e6eb;display:none;flex-direction:column;}',
    '.panel.show{display:flex;}',
    '.head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #f0f1f3;background:#fafbfc;}',
    '.title{font-weight:600;font-size:13px;color:#1f2329;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.count{font-size:12px;color:#3370ff;background:#eaf1ff;border-radius:999px;padding:1px 8px;}',
    '.icon{background:none;border:0;cursor:pointer;color:#6b7280;font-size:15px;line-height:1;padding:2px 4px;}',
    '.players{display:flex;flex-wrap:wrap;gap:4px;padding:8px 12px;border-bottom:1px solid #f5f6f7;max-height:66px;overflow:auto;}',
    '.chip{font-size:11px;color:#4b5563;background:#f2f3f5;border-radius:999px;padding:2px 8px;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.chat{height:196px;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:7px;background:#fff;}',
    '.empty{color:#9aa1ab;font-size:12px;text-align:center;margin:auto;line-height:1.7;}',
    '.msg{font-size:12px;line-height:1.6;color:#1f2329;word-break:break-word;}',
    '.msg b{color:#3370ff;font-weight:600;}',
    '.msg .t{color:#b0b5bd;font-size:10px;margin-left:6px;}',
    '.form{display:flex;gap:6px;padding:8px;border-top:1px solid #f0f1f3;background:#fafbfc;}',
    'input{flex:1;min-width:0;border:1px solid #e5e6eb;border-radius:8px;padding:7px 10px;font:inherit;font-size:12px;outline:none;}',
    'input:focus{border-color:#3370ff;}',
    'button.send{border:0;border-radius:8px;background:#3370ff;color:#fff;font:inherit;font-size:12px;padding:7px 12px;cursor:pointer;}',
    'button.send:disabled{background:#b9cdfd;cursor:not-allowed;}',
    '.tip{padding:6px 12px 9px;font-size:11px;color:#d4380d;background:#fff7f5;display:none;}',
    '.tip.show{display:block;}',
    '.login{padding:14px;font-size:12px;color:#4b5563;text-align:center;line-height:1.8;}',
    '.login a{color:#3370ff;text-decoration:none;font-weight:600;}'
  ].join('');

  var wrap = document.createElement('div');

  var pill = document.createElement('button');
  pill.className = 'pill';
  pill.type = 'button';
  pill.innerHTML = '<span class="dot off"></span><span class="pill-text">联机大厅</span>';
  var dot = pill.querySelector('.dot');
  var pillText = pill.querySelector('.pill-text');

  var panel = document.createElement('div');
  panel.className = 'panel';
  panel.innerHTML = [
    '<div class="head">',
    '  <span class="title">' + escapeHtml(boot.gameName || '联机大厅') + '</span>',
    '  <span class="count">0 人在线</span>',
    '  <button class="icon min" type="button" title="收起">✕</button>',
    '</div>',
    '<div class="players"></div>',
    '<div class="chat"><div class="empty">还没有人说话<br>发一条打个招呼吧</div></div>',
    '<div class="tip"></div>',
    '<form class="form"><input maxlength="' + MAX_LEN + '" placeholder="说点什么…" /><button class="send" type="submit">发送</button></form>'
  ].join('');

  wrap.appendChild(panel);
  wrap.appendChild(pill);
  root.appendChild(style);
  root.appendChild(wrap);

  var countEl = panel.querySelector('.count');
  var playersEl = panel.querySelector('.players');
  var chatEl = panel.querySelector('.chat');
  var tipEl = panel.querySelector('.tip');
  var formEl = panel.querySelector('form');
  var inputEl = panel.querySelector('input');
  var sendEl = panel.querySelector('.send');

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function setOnline(n, list) {
    online = n || 0;
    players = list || [];
    countEl.textContent = online + ' 人在线';
    if (pillText) pillText.textContent = online > 0 ? '联机 · ' + online : '联机大厅';
    if (dot) dot.className = 'dot' + (connected && online > 0 ? '' : ' off');
    playersEl.innerHTML = players.length
      ? players.map(function (name) {
          return '<span class="chip">' + escapeHtml(name) + '</span>';
        }).join('')
      : '<span class="chip">暂时只有你</span>';
  }

  function renderMessages() {
    if (!messages.length) {
      chatEl.innerHTML = '<div class="empty">还没有人说话<br>发一条打个招呼吧</div>';
      return;
    }
    chatEl.innerHTML = messages.slice(-60).map(function (m) {
      var t = String(m.at || '').slice(11, 16);
      return '<div class="msg"><b>' + escapeHtml(m.username) + '</b>' + escapeHtml(m.text) +
        (t ? '<span class="t">' + t + '</span>' : '') + '</div>';
    }).join('');
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  function showTip(text) {
    tipEl.textContent = text;
    tipEl.classList.add('show');
    clearTimeout(showTip._t);
    showTip._t = setTimeout(function () {
      tipEl.classList.remove('show');
    }, 2600);
  }

  function openPanel() {
    open = true;
    panel.classList.add('show');
    pill.style.display = 'none';
    if (!connected && GameHub.isLoggedIn()) initRealtime();
  }

  function closePanel() {
    open = false;
    panel.classList.remove('show');
    pill.style.display = 'inline-flex';
  }

  pill.addEventListener('click', openPanel);
  panel.querySelector('.min').addEventListener('click', closePanel);

  formEl.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = inputEl.value.trim();
    if (!text) return;
    sendEl.disabled = true;
    GameHub.chat(text).then(function (res) {
      sendEl.disabled = false;
      if (!res || !res.ok) {
        showTip((res && res.error) || '发送失败');
        return;
      }
      inputEl.value = '';
    });
  });

  // 未登录：只给登录入口，不建立连接（服务端会拒绝无 token 的连接）
  if (!GameHub.isLoggedIn()) {
    pillText.textContent = '登录后联机';
    panel.querySelector('.players').innerHTML = '';
    panel.querySelector('.chat').innerHTML =
      '<div class="login">登录后可以和其他玩家实时聊天<br><a href="/auth?next=' +
      encodeURIComponent(location.pathname + location.search) + '">去登录 / 注册 ›</a></div>';
    panel.querySelector('.form').style.display = 'none';
    panel.querySelector('.count').textContent = '';
  }

  var inited = false;
  function initRealtime() {
    if (inited || !GameHub.isLoggedIn()) return;
    inited = true;
    GameHub.onPlayers(function (p) {
      setOnline(p.count, p.players);
    })
      .onChat(function (msg) {
        messages.push(msg);
        renderMessages();
      })
      .onLeaderboard(function () {
        /* 主页侧边栏用，这里不处理 */
      });

    GameHub.connect()
      .then(function () {
        connected = true;
        if (dot) dot.className = 'dot';
        return GameHub.getOnline().then(function (res) {
          if (res && res.ok) setOnline(res.count, res.players);
        });
      })
      .catch(function (err) {
        connected = false;
        if (dot) dot.className = 'dot off';
        showTip('联机不可用：' + (err.message || '连接失败'));
      });
  }

  // 只查询在线人数不需要登录：先显示个人数
  GameHub.getOnline().then(function (res) {
    if (res && res.ok) setOnline(res.count, res.players);
  });

  // 登录了就提前连上（不打开面板也能收在线数）
  if (GameHub.isLoggedIn()) initRealtime();

  (document.body || document.documentElement).appendChild(host);
})();
