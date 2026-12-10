/* Mini GameHub Service Worker
 * - 预缓存应用外壳（HTML / CSS / JS / 图标），支持首页离线打开
 * - 导航请求：网络优先，失败回落到缓存的页面或离线首页
 * - 样式/脚本：网络优先（避免发版后老用户一直吃旧 CSS/JS），离线回落缓存
 * - 图片/字体等：缓存优先 + 后台更新（stale-while-revalidate）
 * - API 请求：只走网络，不缓存（避免把用户数据写进缓存），断网时返回 JSON 错误
 */

// 每次发版请同步这个版本号（改了才会重建缓存，否则老用户会一直吃旧 CSS/JS）
const VERSION = 'v2.9.0';
const SHELL_CACHE = 'gamehub-shell-' + VERSION;
const RUNTIME_CACHE = 'gamehub-runtime-' + VERSION;

// 应用外壳：离线时至少首页、样式、脚本、常用页面可用
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/app.css',
  '/app.js',
  '/auth.html',
  '/my-games.html',
  '/stars.html',
  '/user.html',
  '/game.html',
  '/code.html',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png'
];

// 这些路径永远不缓存
const BYPASS_PREFIXES = ['/api/', '/play/', '/vendor/', '/g/', '/u/', '/socket.io/', '/sdk/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // 逐个添加，某个资源 404 不会让整个安装失败
      await Promise.all(
        SHELL_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE && key !== RUNTIME_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

function isBypass(url) {
  return BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

function isCacheableAsset(url, request) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (isBypass(url)) return false;
  return /\.(?:html|css|js|json|png|svg|ico|webp|jpg|jpeg|gif|woff2?|ttf)$/i.test(url.pathname) ||
    url.pathname === '/';
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 接口：只走网络，断网给明确的 JSON
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(JSON.stringify({ ok: false, error: '离线状态，接口不可用' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
          })
      )
    );
    return;
  }

  // 页面导航：网络优先，失败回落到缓存页面 / 离线首页
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          const cache = await caches.open(RUNTIME_CACHE);
          cache.put(request, fresh.clone());
          return fresh;
        } catch (e) {
          const cached = await caches.match(request, { ignoreSearch: true });
          if (cached) return cached;
          const shell = await caches.match('/index.html');
          if (shell) return shell;
          return new Response(
            '<!doctype html><meta charset="utf-8"><title>离线</title>' +
              '<body style="font-family:system-ui;padding:40px;text-align:center">' +
              '<h1>暂时离线</h1><p>网络恢复后刷新即可继续使用 Mini GameHub。</p></body>',
            { headers: { 'Content-Type': 'text/html; charset=utf-8' }, status: 200 }
          );
        }
      })()
    );
    return;
  }

  if (!isCacheableAsset(url, request)) return;

  // CSS / JS 这类会随版本变化的资源：网络优先，拿到就更新缓存；断网再回落缓存
  const urlPath = url.pathname;
  const isVolatile = /\.(css|js)$/i.test(urlPath);

  if (isVolatile) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            const cache = await caches.open(RUNTIME_CACHE);
            cache.put(request, response.clone());
          }
          return response;
        } catch (e) {
          const cached = await caches.match(request, { ignoreSearch: true });
          return cached || Response.error();
        }
      })()
    );
    return;
  }

  // 图片 / 字体等：缓存优先 + 后台更新
  event.respondWith(
    (async () => {
      const cached = await caches.match(request, { ignoreSearch: true });
      const network = fetch(request)
        .then(async (response) => {
          if (response && response.ok) {
            const cache = await caches.open(RUNTIME_CACHE);
            cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => null);
      return cached || (await network) || Response.error();
    })()
  );
});

// 允许页面主动跳过等待，立即启用新版本
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
