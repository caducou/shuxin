/* 见信如树 — 静态资源缓存
   页面和脚本走 network-first（保证一改就能看到），
   字体和图片走 cache-first（它们最大、也最少变）。 */

const CACHE = 'shuxin-v22';
const PRECACHE = [
  './',
  './index.html',
  './privacy.html',
  './style.css',
  './js/app.js',
  './js/art.js',
  './js/tree.js',
  './js/boot.js',
  './js/boot-legacy.js',
  './fonts/fusion-pixel-12-hans.woff2',
  './og.png',
  './og.webp',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(PRECACHE).catch(() => { }))
      .then(() => self.skipWaiting())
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
  const hit = await c.match(req, { ignoreSearch: true });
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
    const hit = await c.match(req, { ignoreSearch: true });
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
