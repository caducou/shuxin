/* 见信如树 — Cloudflare Worker
   信件存在 KV（gzip 压缩后的 JSON），短链 /s/:id 打开；
   可选密码走浏览器端 AES-GCM，服务端只保存密文；
   有效期、撤回、访问次数都在这里判断。 */

const ID_ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz';
const EXPIRES = { '1d': 86400, '7d': 604800, '30d': 2592000, never: null };
const MAX_PAYLOAD = 400000;      // 字符数，约 300KB 以内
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

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* 只取元数据，不下载正文：list 的返回里带 metadata */
async function metaOf(env, id) {
  const res = await env.LETTERS.list({ prefix: 'letter:' + id, limit: 1 });
  const k = res.keys.find(x => x.name === 'letter:' + id);
  return k ? k.metadata || null : null;
}

/* ---------- 创建 ---------- */
async function createLetter(req, env, ctx) {
  const body = await readJson(req);
  if (!body || typeof body.payload !== 'string' || !body.payload) return json({ error: 'bad_request' }, 400);
  if (body.payload.length > MAX_PAYLOAD) return json({ error: 'too_large' }, 413);

  // 轻量限流：同一 IP 每小时最多创建若干封，挡一下脚本刷
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const bucket = 'rl:' + ip + ':' + new Date().toISOString().slice(0, 13);
  const limit = Number(env.RATE_LIMIT) || RATE_LIMIT;
  const used = Number(await env.LETTERS.get(bucket)) || 0;
  if (used >= limit) return json({ error: 'rate_limited' }, 429);
  ctx.waitUntil(env.LETTERS.put(bucket, String(used + 1), { expirationTtl: 3600 * 2 }));

  const now = Math.floor(Date.now() / 1000);
  const span = EXPIRES[body.expires];
  const expiresAt = span === undefined || span === null ? null : now + span;
  const enc = body.enc ? 1 : 0;
  const ownerKey = body.owner && /^[a-f0-9]{16,64}$/i.test(body.owner) ? body.owner : randomHex(24);

  const meta = {
    c: now,
    e: expiresAt,
    m: Number(body.maxViews) > 0 ? Number(body.maxViews) : null,
    x: enc,
    t: typeof body.theme === 'string' ? body.theme.slice(0, 12) : 'leaves',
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
  const opts = { metadata: meta };
  if (expiresAt) opts.expiration = expiresAt + KEEP_AFTER_EXPIRY;
  await env.LETTERS.put('letter:' + id, value, opts);

  const origin = new URL(req.url).origin;
  return json({
    id,
    url: origin + '/s/' + id,
    manage: origin + '/m/' + id + '#k=' + ownerKey,
    key: ownerKey,
    expiresAt,
  });
}

/* ---------- 读取 ---------- */
async function readLetter(id, req, env, ctx) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) return json({ error: 'missing' }, 404);
  if (meta.r) return json({ error: 'revoked' }, 410);

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) return json({ error: 'expired' }, 410);

  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  if (meta.m && views >= meta.m) return json({ error: 'limit' }, 410);

  const vOpts = {};
  if (meta.e) vOpts.expiration = meta.e + KEEP_AFTER_EXPIRY;
  ctx.waitUntil(env.LETTERS.put('views:' + id, String(views + 1), vOpts));

  const head = { x: meta.x, t: meta.t, c: meta.c, e: meta.e, v: views + 1, m: meta.m };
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

/* ---------- 撤回 ---------- */
async function revokeLetter(id, req, env) {
  const body = await readJson(req);
  const key = body && String(body.key || '');
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return json({ error: 'missing' }, 404);
  if (await sha256hex(key) !== got.metadata.o) return json({ error: 'forbidden' }, 403);

  const opts = { metadata: { ...got.metadata, r: 1 } };
  if (got.metadata.e) opts.expiration = got.metadata.e + KEEP_AFTER_EXPIRY;
  await env.LETTERS.put('letter:' + id, got.value, opts);
  return json({ ok: true });
}

/* ---------- 管理 ---------- */
async function manageLetter(id, url, env) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return json({ error: 'missing' }, 404);
  const key = url.searchParams.get('key') || '';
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
  const r = await fetch('/api/letters/' + id + '/manage?key=' + encodeURIComponent(key));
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

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/revoke\/?$/);
    if (m && req.method === 'POST') return revokeLetter(m[1], req, env);

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/manage\/?$/);
    if (m && req.method === 'GET') return manageLetter(m[1], url, env);

    m = p.match(/^\/s\/([a-z0-9]{6,16})\/?$/);
    if (m) return letterPage(m[1], url, env, req);

    m = p.match(/^\/m\/([a-z0-9]{6,16})\/?$/);
    if (m) return managePage(m[1]);

    if (p.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    return env.ASSETS.fetch(req);
  },
};
