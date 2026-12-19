/* 见信如树 — 静态资源缓存
   页面和脚本走 network-first（保证一改就能看到），
   字体和图片走 cache-first（它们最大、也最少变）。
   预缓存只放首屏必需且带版本号的资源：单个失败不拖垮整次安装，
   也不再预缓存页面 og 图等非首屏大图；匹配严格带上 ?v=，避免 immutable 旧缓存串版本。 */

const CACHE = 'shuxin-v34';
const PRECACHE = [
  './',
  './index.html',
  './privacy.html',
  './style.css?v=49',
  './js/app.js?v=49',
  './js/art.js?v=49',
  './js/tree.js?v=49',
  './js/boot.js?v=49',
  './js/boot-legacy.js?v=49',
  './fonts/fusion-pixel-12-hans.woff2',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(cache =>
      // 逐个请求并容错：某一个资源 404/超时不会让整份预缓存全部失败
      Promise.allSettled(PRECACHE.map(async url => {
        const res = await fetch(url, { cache: 'reload' });
        if (res && res.ok) await cache.put(url, res.clone());
      }))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const isAsset = path => /\.(woff2?|ttf|otf|png|jpe?g|webp|gif|svg|ico)$/i.test(path);

async function cacheFirst(req) {
  const c = await caches.open(CACHE);
  // 严格匹配完整 URL（含 ?v=），不同版本的脚本/样式不会互相命中
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) c.put(req, res.clone());
  return res;
}

async function networkFirst(req) {
  const c = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok) c.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await c.match(req);
    if (hit) return hit;
    throw err;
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
