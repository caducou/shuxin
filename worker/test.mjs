/* 见信如树 — Worker 的本地测试
   不依赖 wrangler / miniflare：用一个内存 KV 模拟 LETTERS，
   直接调用 worker 的 fetch，覆盖有效期、校验、次数、撤回、OG 等关键路径。
   跑法：node worker/test.mjs（或 npm test） */

import worker from './index.js';

/* ---------- 内存 KV ---------- */
class MemKV {
  constructor() {
    this.map = new Map();
    this.expiry = new Map();
  }
  async get(key, opts) {
    const e = this.map.get(key);
    if (!e) return null;
    const opt = typeof opts === 'string' ? { type: opts } : (opts || {});
    if (opt.type === 'json') return JSON.parse(e.value);
    return e.value;
  }
  async put(key, value, opts = {}) {
    this.map.set(key, { value, metadata: opts.metadata || null });
    if (opts.expiration) this.expiry.set(key, opts.expiration);
  }
  async getWithMetadata(key) {
    const e = this.map.get(key);
    return e ? { value: e.value, metadata: e.metadata } : { value: null, metadata: null };
  }
  async list({ prefix = '' } = {}) {
    const keys = [...this.map.keys()]
      .filter(k => k.startsWith(prefix))
      .map(name => ({ name, metadata: this.map.get(name).metadata }));
    return { keys, list_complete: true };
  }
}

const HTML = `<!doctype html><html><head>
<title>见信如树</title>
<meta name="description" content="默认描述" />
<meta property="og:title" content="见信如树" />
<meta property="og:description" content="默认描述" />
<meta property="og:url" content="https://x/" />
<meta name="twitter:title" content="见信如树" />
<meta name="twitter:description" content="默认描述" />
<link rel="canonical" href="https://x/" />
</head><body>ok</body></html>`;

function makeEnv(over = {}) {
  return {
    LETTERS: new MemKV(),
    ASSETS: {
      async fetch() {
        return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
    ...over,
  };
}

const ctx = { waitUntil() { } };
const BASE = 'https://shuxin.test';

async function call(env, path, { method = 'GET', body, headers } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return worker.fetch(new Request(BASE + path, init), env, ctx);
}

const letterPayload = extra => JSON.stringify({
  v: 1, t: 'leaves', to: '小满', from: '阿树', m: '海边的夕阳落在你肩上。', p: '', ...extra,
});

async function create(env, extra = {}, over = {}) {
  const res = await call(env, '/api/letters', {
    method: 'POST',
    body: { payload: letterPayload(extra), enc: 0, expires: '30d', theme: 'leaves', ...over },
  });
  return { res, data: await res.clone().json().catch(() => null) };
}

/* ---------- 断言 ---------- */
let pass = 0;
const fails = [];
function ok(cond, name, detail) {
  if (cond) { pass++; return; }
  fails.push(name + (detail ? ' — ' + detail : ''));
}
async function eq(actual, expected, name) {
  ok(actual === expected, name, `期望 ${expected}，实际 ${actual}`);
}

/* ---------- 用例 ---------- */
async function testExpires() {
  const env = makeEnv();
  for (const bad of ['2d', '', 'forever', 3600, null]) {
    const { res, data } = await create(env, {}, { expires: bad });
    await eq(res.status, 400, `非法有效期 ${JSON.stringify(bad)} 应 400`);
    await eq(data && data.error, 'bad_expires', `非法有效期 ${JSON.stringify(bad)} 错误码`);
  }
  const { res, data } = await create(env, {}, { expires: '7d' });
  await eq(res.status, 200, '合法有效期 7d 应 200');
  ok(data.expiresAt > 0, '7d 应返回具体过期时间');
  const never = await create(env, {}, { expires: 'never' });
  await eq(never.data.expiresAt, null, 'never 的 expiresAt 应为 null');
}

async function testPayload() {
  const env = makeEnv();
  const cases = [
    ['不是 JSON', 'not-json', 400],
    ['空正文', JSON.stringify({ m: '   ' }), 400],
    ['缺正文', JSON.stringify({ to: 'x' }), 400],
    ['主题不认识', JSON.stringify({ m: 'hi', t: 'rainbow' }), 400],
    ['照片不是 data url', JSON.stringify({ m: 'hi', p: 'https://x/a.png' }), 400],
    ['照片 base64 非法', JSON.stringify({ m: 'hi', p: 'data:image/png;base64,@@@' }), 400],
  ];
  for (const [name, payload, status] of cases) {
    const res = await call(env, '/api/letters', {
      method: 'POST', body: { payload, enc: 0, expires: '30d', theme: 'leaves' },
    });
    await eq(res.status, status, `payload 校验：${name}`);
  }

  // 正文按 UTF-8 字节算：14 万个汉字约 42 万字节，应 413
  const big = JSON.stringify({ m: '字'.repeat(140000) });
  const res = await call(env, '/api/letters', {
    method: 'POST', body: { payload: big, enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(res.status, 413, 'UTF-8 字节超限应 413');

  // 照片走正常 data url 应通过
  const withPhoto = await create(env, { p: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' });
  await eq(withPhoto.res.status, 200, '合法照片应通过');
}

async function testEncryptedPayload() {
  const env = makeEnv();
  const sealed = JSON.stringify({ v: 1, enc: 1, s: 'salt', i: 'iv', d: 'cipher' });
  const good = await call(env, '/api/letters', {
    method: 'POST', body: { payload: sealed, enc: 1, expires: '1d', theme: 'petals' },
  });
  await eq(good.status, 200, '合法的加密信封应通过');
  const d = await good.json();
  const stored = env.LETTERS.map.get('letter:' + d.id);
  ok(stored && !stored.metadata.s, '加密信不应留正文摘要');
  await eq(stored.metadata.x, 1, '加密标记应为 1');

  const bad = await call(env, '/api/letters', {
    method: 'POST', body: { payload: JSON.stringify({ enc: 1, s: 'a' }), enc: 1, expires: '1d', theme: 'petals' },
  });
  await eq(bad.status, 400, '缺字段的加密信封应 400');

  const mismatch = await call(env, '/api/letters', {
    method: 'POST', body: { payload: letterPayload(), enc: 1, expires: '1d', theme: 'petals' },
  });
  await eq(mismatch.status, 400, '声明加密但载荷不是信封应 400');
}

async function testViews() {
  const env = makeEnv();
  const { data } = await create(env, {}, { maxViews: 1 });
  const id = data.id;

  for (let i = 1; i <= 3; i++) {
    const res = await call(env, '/api/letters/' + id);
    const meta = JSON.parse(decodeURIComponent(res.headers.get('x-letter-meta')));
    await eq(meta.v, 0, `GET 不计数（第 ${i} 次）`);
  }

  const opened = await call(env, '/api/letters/' + id + '/opened', { method: 'POST' });
  await eq(opened.status, 200, 'opened 应 200');
  await eq((await opened.json()).views, 1, 'opened 后 views=1');

  const second = await call(env, '/api/letters/' + id);
  await eq(second.status, 410, 'maxViews=1 第二次 GET 应 410');
  await eq((await second.json()).error, 'limit', '超出次数错误码');

  const again = await call(env, '/api/letters/' + id + '/opened', { method: 'POST' });
  await eq(again.status, 410, '超出次数后 opened 也应 410');

  // 不限次数的信：多次 opened 一直加
  const free = (await create(env)).data.id;
  for (let i = 0; i < 3; i++) await call(env, '/api/letters/' + free + '/opened', { method: 'POST' });
  const r = await call(env, '/api/letters/' + free + '/opened', { method: 'POST' });
  await eq((await r.json()).views, 4, '不限次数的信按次累加');

  // 非法 maxViews
  const bad = await call(env, '/api/letters', {
    method: 'POST',
    body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', maxViews: 100 },
  });
  await eq(bad.status, 400, 'maxViews 超范围应 400');
}

async function testManageAndRevoke() {
  const env = makeEnv();
  const { data } = await create(env);
  const id = data.id, key = data.key;

  const noKey = await call(env, '/api/letters/' + id + '/manage', { method: 'POST', body: { key: '' } });
  await eq(noKey.status, 403, '管理接口空密钥应 403');

  const wrong = await call(env, '/api/letters/' + id + '/manage', { method: 'POST', body: { key: 'deadbeef' } });
  await eq(wrong.status, 403, '管理接口错误密钥应 403');

  const good = await call(env, '/api/letters/' + id + '/manage', { method: 'POST', body: { key } });
  await eq(good.status, 200, '管理接口正确密钥应 200');
  const info = await good.json();
  await eq(info.views, 0, '管理页初始次数为 0');
  await eq(info.maxViews, null, '默认不限次数');

  const getManage = await call(env, '/api/letters/' + id + '/manage?key=' + key);
  await eq(getManage.status, 404, '管理接口不再接受 GET 带 key');

  const revokeWrong = await call(env, '/api/letters/' + id + '/revoke', { method: 'POST', body: { key: 'nope' } });
  await eq(revokeWrong.status, 403, '撤回错误密钥应 403');
  const revoke = await call(env, '/api/letters/' + id + '/revoke', { method: 'POST', body: { key } });
  await eq(revoke.status, 200, '撤回应 200');
  const after = await call(env, '/api/letters/' + id);
  await eq(after.status, 410, '撤回后读取应 410');
  await eq((await after.json()).error, 'revoked', '撤回后错误码');
}

async function testRevokeTTL() {
  const env = makeEnv();
  const { data } = await create(env, {}, { expires: 'never' });
  const before = env.LETTERS.expiry.get('letter:' + data.id);
  ok(before === undefined, '永久信创建时没有 TTL');
  await call(env, '/api/letters/' + data.id + '/revoke', { method: 'POST', body: { key: data.key } });
  const ttl = env.LETTERS.expiry.get('letter:' + data.id);
  ok(ttl > Math.floor(Date.now() / 1000), '撤回后的永久信也应有 30 天 TTL');
}

async function testOgAndAssets() {
  const env = makeEnv();
  const { data } = await create(env, { to: '小满', from: '阿树', m: '海边的夕阳落在你肩上。' });

  const page = await call(env, '/s/' + data.id);
  const html = await page.text();
  ok(html.includes('阿树写给你的信'), 'OG 标题应带署名');
  ok(html.includes('海边的夕阳落在你肩上。'), 'OG 描述应带正文摘要');
  ok(html.includes('<base href="/" />'), '/s 页应注入 base');
  await eq(page.headers.get('referrer-policy'), 'no-referrer', '/s 页 referrer-policy');

  // 旧信没有 meta:<id> 时，退回 KV metadata 也能出标题
  env.LETTERS.map.delete('meta:' + data.id);
  const legacy = await (await call(env, '/s/' + data.id)).text();
  ok(legacy.includes('阿树写给你的信'), '旧信应回退 KV metadata');

  // 加密信的 OG 不能泄露正文
  const sealed = JSON.stringify({ v: 1, enc: 1, s: 'a', i: 'b', d: 'c' });
  const encRes = await call(env, '/api/letters', {
    method: 'POST', body: { payload: sealed, enc: 1, expires: '1d', theme: 'snow' },
  });
  const encId = (await encRes.json()).id;
  const encPage = await (await call(env, '/s/' + encId)).text();
  ok(encPage.includes('一封上了锁的信'), '加密信 OG 应显示上锁');
  ok(!encPage.includes('海边的夕阳'), '加密信 OG 不应漏正文');

  // 静态资源也带安全头
  const asset = await call(env, '/');
  await eq(asset.headers.get('x-frame-options'), 'SAMEORIGIN', '静态资源补 x-frame-options');
  await eq(asset.headers.get('referrer-policy'), 'no-referrer', '静态资源补 referrer-policy');
}

async function testRateLimit() {
  const env = makeEnv({ RATE_LIMIT: '2' });
  const a = await create(env);
  const b = await create(env);
  const c = await create(env);
  await eq(a.res.status, 200, '限流下第 1 封应成功');
  await eq(b.res.status, 200, '限流下第 2 封应成功');
  await eq(c.res.status, 429, '限流下第 3 封应 429');
  await eq(c.data.error, 'rate_limited', '限流错误码');
}

/* ---------- 跑 ---------- */
const suites = [
  ['有效期白名单', testExpires],
  ['payload 校验', testPayload],
  ['加密信封', testEncryptedPayload],
  ['打开次数', testViews],
  ['管理与撤回', testManageAndRevoke],
  ['撤回 TTL', testRevokeTTL],
  ['OG 与安全头', testOgAndAssets],
  ['限流', testRateLimit],
];

for (const [name, fn] of suites) {
  const before = fails.length;
  try { await fn(); }
  catch (e) { fails.push(name + ' — 抛错：' + (e && e.message)); }
  console.log((fails.length === before ? '  ok  ' : ' FAIL ') + name);
}

if (fails.length) {
  console.error('\n失败 ' + fails.length + ' 项：');
  for (const f of fails) console.error(' - ' + f);
  process.exit(1);
}
console.log('\n全部通过：' + pass + ' 条断言');
