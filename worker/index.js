/* 见信如树 — Cloudflare Worker
   信件存在 KV（gzip 压缩后的 JSON），短链 /s/:id 打开；
   可选密码走浏览器端 AES-GCM，服务端只保存密文；
   有效期、撤回、访问次数都在这里判断。 */

const ID_ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz';
const EXPIRES = { '1d': 86400, '7d': 604800, '30d': 2592000, never: null };
const THEMES = new Set(['leaves', 'petals', 'ginkgo', 'maple', 'snow', 'wave']);
const MAX_PAYLOAD = 400000;      // UTF-8 字节数，约 400KB
const MAX_VIEWS = 99;            // "最多打开 N 次"的上限
const RATE_LIMIT = 15;           // 同一 IP 每小时最多创建 15 封
const KEEP_AFTER_EXPIRY = 30 * 86400;

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  },
});

function randomId(n = 8) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const b of a) s += ID_ALPHABET[b % ID_ALPHABET.length];
  return s;
}

function randomHex(bytes = 24) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function gzip(str) {
  const stream = new Blob([new TextEncoder().encode(str)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

/* 写入前先确认这是一封能打开的信：
   普通信件要有非空正文，加密信件要有完整的密文信封，
   主题、照片格式也一并校验，别存进去一条打不开的记录。 */
function validatePayload(payload, enc) {
  let data;
  try { data = JSON.parse(payload); } catch { return 'bad_payload'; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'bad_payload';

  if (enc) {
    if (data.enc !== 1) return 'bad_payload';
    if (typeof data.s !== 'string' || typeof data.i !== 'string' || typeof data.d !== 'string') return 'bad_payload';
    if (!data.s || !data.i || !data.d) return 'bad_payload';
    return null;
  }

  if (typeof data.m !== 'string' || !data.m.trim()) return 'bad_payload';
  if (data.m.length > 5000) return 'bad_payload';
  if (data.t !== undefined && (typeof data.t !== 'string' || !THEMES.has(data.t))) return 'bad_payload';
  if (data.to !== undefined && typeof data.to !== 'string') return 'bad_payload';
  if (data.from !== undefined && typeof data.from !== 'string') return 'bad_payload';
  if (data.p) {
    if (typeof data.p !== 'string') return 'bad_payload';
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(data.p)) return 'bad_payload';
  }
  return null;
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* /s 页要的只是标题和摘要，所以单独存一份很小的 meta:<id>：
   list() 是最终一致、还可能慢半拍，读单个 key 稳得多，也不用把正文拉下来。 */
async function metaOf(env, id) {
  const brief = await env.LETTERS.get('meta:' + id);
  if (brief) {
    try { return JSON.parse(brief); } catch { }
  }
  // 早期创建的信没有 meta:<id>，退回 KV 元数据（会顺带读正文，只发生在旧链接上）
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  return got.metadata || null;
}

/* ---------- 创建 ---------- */
async function createLetter(req, env, ctx) {
  const body = await readJson(req);
  if (!body || typeof body.payload !== 'string' || !body.payload) return json({ error: 'bad_request' }, 400);

  // 先按字符数挡一次（UTF-8 的字节数只会更多），再按真实字节数算
  if (body.payload.length > MAX_PAYLOAD) return json({ error: 'too_large' }, 413);
  if (new TextEncoder().encode(body.payload).length > MAX_PAYLOAD) return json({ error: 'too_large' }, 413);

  const enc = body.enc ? 1 : 0;
  const bad = validatePayload(body.payload, enc);
  if (bad) return json({ error: bad }, 400);

  // 有效期只认白名单：不认识的值直接拒绝，绝不静默变成"永久"
  const expKey = body.expires === undefined ? '30d' : body.expires;
  if (typeof expKey !== 'string' || !Object.prototype.hasOwnProperty.call(EXPIRES, expKey)) {
    return json({ error: 'bad_expires' }, 400);
  }

  const theme = body.theme === undefined ? 'leaves' : body.theme;
  if (typeof theme !== 'string' || !THEMES.has(theme)) return json({ error: 'bad_theme' }, 400);

  let maxViews = null;
  if (body.maxViews !== undefined && body.maxViews !== null && body.maxViews !== 0) {
    const n = Number(body.maxViews);
    if (!Number.isInteger(n) || n < 1 || n > MAX_VIEWS) return json({ error: 'bad_max_views' }, 400);
    maxViews = n;
  }

  // 轻量限流：同一 IP 每小时最多创建若干封，挡一下脚本刷
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const bucket = 'rl:' + ip + ':' + new Date().toISOString().slice(0, 13);
  const limit = Number(env.RATE_LIMIT) || RATE_LIMIT;
  const used = Number(await env.LETTERS.get(bucket)) || 0;
  if (used >= limit) return json({ error: 'rate_limited' }, 429);
  ctx.waitUntil(env.LETTERS.put(bucket, String(used + 1), { expirationTtl: 3600 * 2 }));

  const now = Math.floor(Date.now() / 1000);
  const span = EXPIRES[expKey];
  const expiresAt = span === null ? null : now + span;
  const ownerKey = body.owner && /^[a-f0-9]{16,64}$/i.test(body.owner) ? body.owner : randomHex(24);

  const meta = {
    c: now,
    e: expiresAt,
    m: maxViews,
    x: enc,
    t: theme,
    o: await sha256hex(ownerKey),
  };

  // 没加密时顺手留一点摘要，给社交预览和 /m 页用；加密时不碰正文
  if (!enc) {
    try {
      const d = JSON.parse(body.payload);
      meta.to = String(d.to || '').slice(0, 16);
      meta.f = String(d.from || '').slice(0, 16);
      meta.s = String(d.m || '').replace(/\s+/g, ' ').slice(0, 48);
    } catch { }
  }

  const id = randomId(8);
  const value = await gzip(body.payload);
  const keep = expiresAt ? { expiration: expiresAt + KEEP_AFTER_EXPIRY } : {};
  const brief = { c: now, e: expiresAt, x: enc, t: theme, to: meta.to, f: meta.f, s: meta.s };

  await Promise.all([
    env.LETTERS.put('letter:' + id, value, { metadata: meta, ...keep }),
    env.LETTERS.put('meta:' + id, JSON.stringify(brief), keep),
  ]);

  const origin = new URL(req.url).origin;
  return json({
    id,
    url: origin + '/s/' + id,
    manage: origin + '/m/' + id + '#k=' + ownerKey,
    key: ownerKey,
    expiresAt,
    maxViews,
  });
}

/* ---------- 读取 ----------
   GET 只负责把信交出去，不计数：聊天软件的预览抓取、刷新、
   加密信输错密码，都不应该消耗"只看一次"的机会。 */
async function readLetter(id, req, env, ctx) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) return json({ error: 'missing' }, 404);
  if (meta.r) return json({ error: 'revoked' }, 410);

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) return json({ error: 'expired' }, 410);

  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  if (meta.m && views >= meta.m) return json({ error: 'limit' }, 410);

  const head = { x: meta.x, t: meta.t, c: meta.c, e: meta.e, v: views, m: meta.m };
  return new Response(got.value, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'x-letter-meta': encodeURIComponent(JSON.stringify(head)),
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

/* ---------- 记一次打开 ----------
   由前端在信真正展示出来之后调用，所以密码错的尝试不会计数。
   KV 的读改写不是原子的：同一秒并发打开可能多记一次或少记一次，
   次数只当"大约"用；要严格计数得换 Durable Object。 */
async function openLetter(id, env) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) return json({ error: 'missing' }, 404);
  if (meta.r) return json({ error: 'revoked' }, 410);

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) return json({ error: 'expired' }, 410);

  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  if (meta.m && views >= meta.m) return json({ error: 'limit' }, 410);

  const next = views + 1;
  const vOpts = meta.e ? { expiration: meta.e + KEEP_AFTER_EXPIRY } : {};
  await env.LETTERS.put('views:' + id, String(next), vOpts);
  return json({ views: next, maxViews: meta.m });
}

/* ---------- 撤回 ---------- */
async function revokeLetter(id, req, env) {
  const body = await readJson(req);
  const key = body && String(body.key || '');
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return json({ error: 'missing' }, 404);
  if (await sha256hex(key) !== got.metadata.o) return json({ error: 'forbidden' }, 403);

  const opts = { metadata: { ...got.metadata, r: 1 } };
  // 永久的信撤回后也要有个清理期限，不然会一直留在 KV 里
  opts.expiration = (got.metadata.e || Math.floor(Date.now() / 1000)) + KEEP_AFTER_EXPIRY;
  await env.LETTERS.put('letter:' + id, got.value, opts);
  return json({ ok: true });
}

/* ---------- 管理 ---------- */
async function manageLetter(id, req, env) {
  const body = await readJson(req);
  const key = body && typeof body.key === 'string' ? body.key : '';
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return json({ error: 'missing' }, 404);
  if (await sha256hex(key) !== got.metadata.o) return json({ error: 'forbidden' }, 403);

  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  return json({
    id,
    createdAt: got.metadata.c,
    expiresAt: got.metadata.e,
    views,
    maxViews: got.metadata.m,
    revoked: !!got.metadata.r,
    locked: !!got.metadata.x,
  });
}

/* ---------- /s/:id 页面 ---------- */
async function letterPage(id, url, env, req) {
  // 不要带上条件请求头，否则可能拿到 304 空正文
  const res = await env.ASSETS.fetch(new URL('/index.html', url));
  let html = await res.text();

  const meta = await metaOf(env, id);
  let title = '见信如树';
  let desc = '写一封信，把它撕开、种下，长成一棵树，再把链接寄出去。';

  if (meta) {
    if (meta.x) {
      title = '一封上了锁的信';
      desc = '有人给你留了一封信，输入密码才能打开。';
    } else {
      const who = meta.f ? meta.f + '写给你的信' : (meta.to ? '写给' + meta.to + '的信' : '有人写给你一封信');
      title = who + ' · 见信如树';
      desc = meta.s ? meta.s : '打开看看，这封信长成了一棵树。';
    }
  }

  const ogUrl = url.origin + '/s/' + id;
  // 短链在 /s/ 下，页面里的相对路径（style.css、js/app.js、sw.js）要先钉回根目录
  html = html.replace('<head>', '<head>\n<base href="/" />');
  html = html
    .replace(/<title>[\s\S]*?<\/title>/, '<title>' + esc(title) + '</title>')
    .replace(/(<meta name="description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<meta property="og:title" content=")[^"]*(")/, '$1' + esc(title) + '$2')
    .replace(/(<meta property="og:description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<meta property="og:url" content=")[^"]*(")/, '$1' + esc(ogUrl) + '$2')
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, '$1' + esc(title) + '$2')
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<link rel="canonical" href=")[^"]*(")/, '$1' + esc(ogUrl) + '$2');

  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}

/* ---------- /m/:id 管理页 ---------- */
function managePage(id) {
  const html = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>管理这封信 · 见信如树</title>
<style>
  :root{--ink:#26282c;--soft:rgba(38,40,44,.62)}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#e6e7e9;color:var(--ink);
       font:13px/1.7 "Fusion Pixel","Songti SC",serif}
  .box{width:min(88vw,360px);padding:28px 24px;border-radius:20px;background:rgba(255,255,255,.82);
       box-shadow:0 20px 50px rgba(24,26,30,.12)}
  h1{margin:0 0 14px;font-size:15px;font-weight:400;letter-spacing:.16em}
  dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 18px}
  dt{color:var(--soft)}
  dd{margin:0}
  button{width:100%;height:42px;border:0;border-radius:21px;font:inherit;color:#fff;
         background:rgba(38,40,44,.86);cursor:pointer}
  button[disabled]{opacity:.4;cursor:default}
  .ghost{background:rgba(255,255,255,.7);color:var(--ink);box-shadow:inset 0 0 0 1px rgba(38,40,44,.16);margin-top:10px}
  .msg{margin-top:12px;font-size:12px;color:var(--soft);min-height:1em}
</style></head><body>
<div class="box">
  <h1>管理这封信</h1>
  <dl>
    <dt>创建</dt><dd id="c">—</dd>
    <dt>状态</dt><dd id="s">—</dd>
    <dt>过期</dt><dd id="e">—</dd>
    <dt>打开次数</dt><dd id="v">—</dd>
    <dt>次数说明</dt><dd>近似值，用于"只看一次"</dd>
  </dl>
  <button id="revoke">撤回这封信</button>
  <button class="ghost" id="back">回到首页</button>
  <p class="msg" id="msg"></p>
</div>
<script>
const id = location.pathname.split('/').filter(Boolean).pop();
const key = decodeURIComponent(location.hash.replace(/^#k=/, ''));
const $ = s => document.querySelector(s);
const fmt = t => t ? new Date(t * 1000).toLocaleString('zh-CN') : '永久';
async function load() {
  // 密钥放在 body 里，不放进 URL：query 会进访问日志和 Referer
  const r = await fetch('/api/letters/' + id + '/manage', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { $('#msg').textContent = d.error === 'forbidden' ? '管理密钥不对，打不开。' : '这封信已经找不到了。'; $('#revoke').disabled = true; return; }
  $('#c').textContent = fmt(d.createdAt);
  $('#s').textContent = d.revoked ? '已撤回' : '正常';
  $('#e').textContent = fmt(d.expiresAt);
  $('#v').textContent = d.views + (d.maxViews ? ' / ' + d.maxViews : '');
  $('#revoke').disabled = !!d.revoked;
}
$('#revoke').onclick = async () => {
  if (!confirm('撤回后，这个链接就打不开了。确定吗？')) return;
  const r = await fetch('/api/letters/' + id + '/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key })
  });
  $('#msg').textContent = r.ok ? '已撤回，链接现在打不开了。' : '撤回失败，请稍后再试。';
  if (r.ok) { $('#s').textContent = '已撤回'; $('#revoke').disabled = true; }
};
$('#back').onclick = () => location.href = '/';
load();
</script></body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    },
  });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/api/letters' && req.method === 'POST') return createLetter(req, env, ctx);

    let m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/?$/);
    if (m && req.method === 'GET') return readLetter(m[1], req, env, ctx);

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/opened\/?$/);
    if (m && req.method === 'POST') return openLetter(m[1], env);

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/revoke\/?$/);
    if (m && req.method === 'POST') return revokeLetter(m[1], req, env);

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/manage\/?$/);
    if (m && req.method === 'POST') return manageLetter(m[1], req, env);

    m = p.match(/^\/s\/([a-z0-9]{6,16})\/?$/);
    if (m) return letterPage(m[1], url, env, req);

    m = p.match(/^\/m\/([a-z0-9]{6,16})\/?$/);
    if (m) return managePage(m[1]);

    if (p.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    // 静态资源也套一层安全头；cache-control 等原有头保持不动
    const res = await env.ASSETS.fetch(req);
    const h = new Headers(res.headers);
    h.set('referrer-policy', 'no-referrer');
    h.set('x-content-type-options', 'nosniff');
    h.set('x-frame-options', 'SAMEORIGIN');
    h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
};
