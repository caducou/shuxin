/* 见信如树 — 静态资源缓存
   页面和脚本走 network-first（保证一改就能看到），
   字体和图片走 cache-first（它们最大、也最少变）。
   预缓存只放首屏必需且带版本号的资源：单个失败不拖垮整次安装，
   也不再预缓存页面 og 图等非首屏大图；匹配严格带上 ?v=，避免 immutable 旧缓存串版本。 */

const CACHE = 'shuxin-v53';
const MARKER = './__precache-complete-v41';
const PRECACHE = [
  './',
  './index.html',
  './privacy.html',
  './roam.html',
  './roam-write.html',
  './js/roam-write.js?v=68',
  './roam.css?v=68',
  './js/roam.js?v=68',
  './style.css?v=68',
  './js/app.js?v=68',
  './js/art.js?v=68',
  './js/tree.js?v=68',
  './js/boot.js?v=68',
  './js/boot-legacy.js?v=68',
  './js/i18n.js?v=68',
  './js/ui.js?v=68',
  './js/telemetry.js?v=68',
  './js/turnstile.js?v=68',
  './js/qr.js?v=68',
  './fonts/fusion-pixel-12-hans.woff2?v=68',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    let missing = 0;
    await Promise.all(PRECACHE.map(async url => {
      try {
        // 不要强制绕过 HTTP 缓存：页面刚下载过的资源会被迫重下第二遍。
        // 默认缓存策略优先复用 HTTP 缓存（带 ?v= 的静态资源 immutable），首访不重复下载约 770KB。
        const res = await fetch(url);
        if (res && res.ok) await cache.put(url, res.clone());
        else missing++;
      } catch { missing++; }
    }));
    // 全部成功才写完成标记；部分失败时 activate 保留上一版完整缓存作为兜底，不直接删光
    if (!missing) {
      try { await cache.put(MARKER, new Response('1')); } catch { /* ignore */ }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    const others = keys.filter(k => k !== CACHE && /^shuxin-v\d+$/.test(k))
      .sort((a, b) => (parseInt(b.split('-v')[1], 10) || 0) - (parseInt(a.split('-v')[1], 10) || 0));
    const keep = new Set([CACHE]);
    let complete = false;
    try {
      const cur = await caches.open(CACHE);
      complete = !!(await cur.match(MARKER));
    } catch { complete = false; }
    // 本次预缓存不完整（部分资源失败）时保留最近一版旧缓存，至少不让离线能力全失
    if (!complete && others.length) keep.add(others[0]);
    await Promise.all(keys.filter(k => !keep.has(k)).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

const isAsset = path => /\.(woff2?|ttf|otf|png|jpe?g|webp|gif|svg|ico)$/i.test(path);

/* 离线兜底跨缓存查找：本次预缓存部分失败时 activate 会保留上一版完整缓存，
   这里必须真的去查它，否则保留只是占空间。
   顺序：当前缓存精确匹配 → 旧版缓存精确匹配 → 旧版缓存忽略 ?v= 匹配
   （新版 index 已请求 ?v=新 的脚本而旧缓存只有 ?v=旧 时，离线用旧版整套也好过 503；
   只在网络失败时走这条，在线时永远拿新版，不会串版本）。 */
async function matchFallback(req) {
  const cur = await caches.open(CACHE);
  const hit = await cur.match(req);
  if (hit) return hit;
  let keys = [];
  try { keys = await caches.keys(); } catch { return null; }
  const olds = keys.filter(k => k !== CACHE && /^shuxin-v\d+$/.test(k))
    .sort((a, b) => (parseInt(b.split('-v')[1], 10) || 0) - (parseInt(a.split('-v')[1], 10) || 0));
  for (const name of olds) {
    try {
      const c = await caches.open(name);
      const exact = await c.match(req);
      if (exact) return exact;
    } catch { /* 继续找下一版 */ }
  }
  for (const name of olds) {
    try {
      const c = await caches.open(name);
      const loose = await c.match(req, { ignoreSearch: true });
      if (loose) return loose;
    } catch { /* 继续找下一版 */ }
  }
  return null;
}

async function cacheFirst(req) {
  const c = await caches.open(CACHE);
  // 严格匹配完整 URL（含 ?v=），不同版本的脚本/样式不会互相命中
  const hit = await c.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && res.ok) c.put(req, res.clone());
    return res;
  } catch {
    // 离线：先查保留的旧版缓存（预缓存部分失败时靠它兜底），实在没有才 503
    const fallback = await matchFallback(req);
    if (fallback) return fallback;
    return new Response('', { status: 503, statusText: 'offline' });
  }
}

const OFFLINE_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>离线了 · 见信如树</title>' +
  '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#d9dbdd;color:#26282c;' +
  'font:14px/1.9 system-ui,sans-serif;text-align:center;padding:24px}p{max-width:22em}</style></head>' +
  '<body><div><p>当前网络断开了，这页还没有缓存。</p>' +
  '<p><a href="./">回到首页</a> · 已打开过的页面和字体仍可离线使用。</p></div></body></html>';

async function networkFirst(req) {
  const c = await caches.open(CACHE);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res && res.ok) c.put(req, res.clone());
    return res;
  } catch {
    const hit = await matchFallback(req);
    if (hit) return hit;
    // 离线且没有缓存：导航请求给一页能看懂的离线说明；静态资源返回 503，不抛浏览器错误页
    if (req.mode === 'navigate') {
      const fallback = (await matchFallback('./index.html')) || (await matchFallback('./'));
      if (fallback) return fallback;
      return new Response(OFFLINE_HTML, {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    return new Response('', { status: 503, statusText: 'offline' });
  }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 短链、接口、后台和管理页是动态内容，交给网络，不进缓存
  if (url.pathname.startsWith('/api/') || /^\/s\/[a-z0-9]+/.test(url.pathname)) return;
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return;
  if (url.pathname.startsWith('/m/')) return;
  e.respondWith(isAsset(url.pathname) ? cacheFirst(req) : networkFirst(req));
});
