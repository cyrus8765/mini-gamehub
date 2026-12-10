/*!
 * Mini GameHub 游戏 SDK v2.9.0
 * ---------------------------------------------------------------------------
 * 给上传到平台的 HTML5 游戏用：排行榜提交 / 查询、实时聊天、在线人数。
 * 纯浏览器端，无依赖；socket.io 客户端按需从 /socket.io/socket.io.js 加载。
 *
 * 最简用法（游戏页面里，脚本放 </body> 前）：
 *   <script src="/sdk/gamehub-sdk.js"></script>
 *   <script>
 *     GameHub.init();                       // 自动识别 gameId 与登录态
 *     GameHub.submitScore(1234);            // 提交分数（未登录会静默失败）
 *     GameHub.getLeaderboard().then(console.log);
 *     GameHub.onChat(msg => console.log(msg.username, msg.text));
 *   </script>
 *
 * 说明：
 *   - gameId 从 window.__GAMEHUB__.gameId（平台注入）或 /play/<id>/ 路径里取
 *   - token 默认读 localStorage.gamehub_token；独立播放域名下请 init({ token })
 *   - 所有方法都返回 Promise，失败不会抛异常，而是 { ok:false, error }
 */
(function (global) {
  'use strict';

  // 平台会注入一次、作者也可能自己引一次：重复加载时保留已有实例，
  // 否则前面注册的 onChat/onScore 回调会被新实例清空。
  if (global.GameHub && global.GameHub.version) {
    var prevBoot = global.__GAMEHUB__ || {};
    if (prevBoot.gameId) global.GameHub.init({ gameId: prevBoot.gameId });
    return;
  }

  var TOKEN_KEY = 'gamehub_token';
  var boot = global.__GAMEHUB__ || {};

  var state = {
    gameId: boot.gameId || '',
    gameName: boot.gameName || '',
    token: '',
    socket: null,
    socketLoading: null,
    joined: false,
    handlers: { chat: [], players: [], leaderboard: [], score: [] }
  };

  function guessGameId() {
    if (state.gameId) return state.gameId;
    var m = String(location.pathname || '').match(/\/play\/([^\/]+)/);
    if (m) state.gameId = decodeURIComponent(m[1]);
    return state.gameId;
  }

  function getToken() {
    if (state.token) return state.token;
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch (e) {
      return '';
    }
  }

  function authHeaders(extra) {
    var headers = extra || {};
    var token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return headers;
  }

  function jsonFetch(url, options) {
    var opts = options || {};
    opts.headers = authHeaders(opts.headers || {});
    return fetch(url, opts)
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok || !data || data.ok === false) {
            return { ok: false, status: res.status, error: (data && data.error) || ('HTTP ' + res.status) };
          }
          return data;
        });
      })
      .catch(function (err) {
        return { ok: false, error: err.message || '网络错误' };
      });
  }

  function emit(kind, payload) {
    (state.handlers[kind] || []).forEach(function (fn) {
      try {
        fn(payload);
      } catch (e) {
        console.warn('[GameHub] 回调出错:', e);
      }
    });
  }

  // 动态加载 socket.io 客户端（只在真正用到实时功能时加载）
  function loadSocketClient() {
    if (global.io) return Promise.resolve(global.io);
    if (state.socketLoading) return state.socketLoading;
    state.socketLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '/socket.io/socket.io.js';
      s.async = true;
      s.onload = function () {
        global.io ? resolve(global.io) : reject(new Error('socket.io 客户端加载失败'));
      };
      s.onerror = function () {
        reject(new Error('socket.io 客户端加载失败'));
      };
      document.head.appendChild(s);
    });
    return state.socketLoading;
  }

  var GameHub = {
    version: '2.9.0',

    get gameId() {
      return guessGameId();
    },

    get username() {
      return state.username || '';
    },

    init: function (options) {
      var opts = options || {};
      if (opts.gameId) state.gameId = String(opts.gameId);
      if (opts.token) state.token = String(opts.token);
      if (opts.username) state.username = String(opts.username);
      guessGameId();
      return this;
    },

    isLoggedIn: function () {
      return !!getToken();
    },

    /* ---------------- 排行榜 ---------------- */

    // 提交分数：平台只保留你的最高分，返回 { best, rank, improved }
    submitScore: function (score, meta) {
      var gameId = guessGameId();
      if (!gameId) return Promise.resolve({ ok: false, error: '缺少 gameId' });
      if (!getToken()) return Promise.resolve({ ok: false, error: '未登录，无法提交分数' });
      return jsonFetch('/api/sdk/score', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: gameId, score: score, meta: meta })
      }).then(function (res) {
        if (res.ok) emit('score', res);
        return res;
      });
    },

    // 榜单：返回 { top: [{rank, username, score, updatedAt}], me }
    getLeaderboard: function (limit) {
      var gameId = guessGameId();
      if (!gameId) return Promise.resolve({ ok: false, error: '缺少 gameId' });
      var n = Math.max(1, Math.min(50, Number(limit) || 10));
      return jsonFetch('/api/sdk/leaderboard/' + encodeURIComponent(gameId) + '?limit=' + n);
    },

    // 我的最好成绩
    getMyBest: function () {
      var gameId = guessGameId();
      if (!gameId) return Promise.resolve({ ok: false, error: '缺少 gameId' });
      return jsonFetch('/api/sdk/me/' + encodeURIComponent(gameId));
    },

    /* ---------------- 实时联机 ---------------- */

    // 建立 socket 连接并加入本游戏房间（重复调用安全）
    connect: function () {
      var gameId = guessGameId();
      if (!gameId) return Promise.reject(new Error('缺少 gameId'));
      if (!getToken()) return Promise.reject(new Error('未登录'));
      if (state.socket && state.socket.connected) {
        if (!state.joined) this.join();
        return Promise.resolve(state.socket);
      }
      return loadSocketClient().then(function (io) {
        return new Promise(function (resolve, reject) {
          var socket = io({
            path: '/socket.io',
            auth: { token: getToken() },
            transports: ['websocket', 'polling'],
            reconnectionAttempts: 5,
            reconnectionDelay: 1200
          });
          state.socket = socket;

          socket.on('connect', function () {
            socket.emit('lobby:join', { gameId: gameId }, function (ack) {
              state.joined = !!(ack && ack.ok);
              if (ack && ack.ok) emit('players', ack);
              resolve(socket);
            });
          });
          socket.on('connect_error', function (err) {
            reject(new Error(err && err.message ? err.message : '连接失败'));
            socket.close();
            state.socket = null;
          });
          socket.on('lobby:state', function (payload) {
            emit('players', payload);
          });
          socket.on('lobby:player-join', function (payload) {
            emit('players', payload);
          });
          socket.on('lobby:player-leave', function (payload) {
            emit('players', payload);
          });
          socket.on('chat:message', function (msg) {
            emit('chat', msg);
          });
          socket.on('leaderboard:update', function (payload) {
            emit('leaderboard', payload);
          });
          socket.on('disconnect', function () {
            state.joined = false;
          });
        });
      });
    },

    join: function () {
      if (!state.socket) return this.connect();
      var gameId = guessGameId();
      state.socket.emit('lobby:join', { gameId: gameId });
      state.joined = true;
      return Promise.resolve(state.socket);
    },

    leave: function () {
      if (state.socket) state.socket.emit('lobby:leave');
      state.joined = false;
    },

    // 发聊天（进入房间后可用）
    chat: function (text) {
      var self = this;
      return this.connect().then(function (socket) {
        return new Promise(function (resolve) {
          socket.emit('chat:send', { text: text }, function (ack) {
            resolve(ack || { ok: false, error: '无响应' });
          });
        });
      });
    },

    // 在线人数（不依赖 socket，未登录也能查）
    getOnline: function () {
      var gameId = guessGameId();
      if (!gameId) return Promise.resolve({ ok: false, error: '缺少 gameId' });
      return jsonFetch('/api/games/' + encodeURIComponent(gameId) + '/online');
    },

    /* ---------------- 事件订阅 ---------------- */

    onChat: function (fn) {
      state.handlers.chat.push(fn);
      return this;
    },
    onPlayers: function (fn) {
      state.handlers.players.push(fn);
      return this;
    },
    onLeaderboard: function (fn) {
      state.handlers.leaderboard.push(fn);
      return this;
    },
    onScore: function (fn) {
      state.handlers.score.push(fn);
      return this;
    },
    off: function () {
      state.handlers = { chat: [], players: [], leaderboard: [], score: [] };
      return this;
    },

    disconnect: function () {
      if (state.socket) {
        state.socket.close();
        state.socket = null;
      }
      state.joined = false;
      return this;
    }
  };

  global.GameHub = GameHub;
})(window);
