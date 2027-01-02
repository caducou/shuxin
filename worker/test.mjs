/* 见信如树 — Worker 的本地测试
   不依赖 wrangler / miniflare：用一个内存 KV 模拟 LETTERS，
   直接调用 worker 的 fetch，覆盖有效期、校验、次数、撤回、OG 等关键路径。
   跑法：node worker/test.mjs（或 npm test） */

import worker, { Counters, fitIndexMeta, inspectWebp } from './index.js';
import { gunzipSync } from 'node:zlib';
import { readFileSync, existsSync } from 'node:fs';
import { I18N_DYNAMIC_PREFIXES, I18N_ALLOWLIST } from './i18n-allowlist.mjs';

function readFrontSrc() {
  return ['app.js', 'ui.js', 'telemetry.js', 'turnstile.js', 'i18n.js', 'qr.js']
    .map(f => readFileSync(new URL('../public/js/' + f, import.meta.url), 'utf8')).join('\n');
}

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
    // 与线上 Cloudflare KV 一致：expirationTtl 必须至少 60 秒
    if (opts.expirationTtl != null && Number(opts.expirationTtl) < 60) {
      throw new Error('Invalid expiration_ttl of ' + opts.expirationTtl + '. Expiration TTL must be at least 60.');
    }
    this.map.set(key, { value, metadata: opts.metadata || null, expirationTtl: opts.expirationTtl || null });
    if (opts.expiration) this.expiry.set(key, opts.expiration);
    if (opts.expirationTtl) this.expiry.set(key, Math.floor(Date.now() / 1000) + Number(opts.expirationTtl));
  }
  async getWithMetadata(key) {
    const e = this.map.get(key);
    return e ? { value: e.value, metadata: e.metadata } : { value: null, metadata: null };
  }
  async delete(key) {
    this.map.delete(key);
    this.expiry.delete(key);
  }
  async list({ prefix = '', limit = 1000, cursor } = {}) {
    const all = [...this.map.keys()]
      .filter(k => k.startsWith(prefix))
      .sort();
    let start = 0;
    if (cursor) {
      try { start = Number(Buffer.from(cursor, 'base64url').toString('utf8')) || 0; } catch { start = 0; }
    }
    const slice = all.slice(start, start + limit);
    const next = start + slice.length;
    const complete = next >= all.length;
    const res = {
      keys: slice.map(name => ({ name, metadata: this.map.get(name).metadata })),
      list_complete: complete,
    };
    if (!complete) res.cursor = Buffer.from(String(next), 'utf8').toString('base64url');
    return res;
  }
}

/* 内存版 Durable Object 命名空间：直接实例化 Counters 并按对象排队串行执行 */
class FakeCounters {
  constructor() {
    this.stores = new Map();
    this.objects = new Map();
    this.alarms = new Map();
  }
  idFromName(name) { return String(name); }
  get(id) {
    const self = this;
    if (!this.objects.has(id)) {
      const store = new Map();
      let alarmAt = 0;
      const state = {
        storage: {
          async get(k) { return store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined; },
          async put(k, v) { store.set(k, JSON.parse(JSON.stringify(v))); },
          async delete(k) { store.delete(k); },
          async setAlarm(ts) { alarmAt = Number(ts) || 0; self.alarms.set(id, alarmAt); },
          async deleteAlarm() { alarmAt = 0; self.alarms.set(id, 0); },
        },
      };
      const obj = new Counters(state, {});
      obj.__tail = Promise.resolve();
      this.stores.set(id, store);
      this.objects.set(id, obj);
      this.alarms.set(id, 0);
    }
    const obj = this.objects.get(id);
    // 模拟真实 DO：闹钟时间已到时在执行请求前后触发 alarm()
    const fireDueAlarm = async () => {
      const at = self.alarms.get(id) || 0;
      if (!at || at > Date.now()) return;
      self.alarms.set(id, 0);
      await obj.alarm();
    };
    return {
      fetch: (input, init) => {
        const req = new Request(input, init);
        const run = obj.__tail.then(async () => {
          await fireDueAlarm();
          const res = await obj.fetch(req);
          await fireDueAlarm();
          return res;
        });
        obj.__tail = run.then(() => { }, () => { });
        return run;
      },
    };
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

const pending = [];
const ctx = {
  waitUntil(p) { pending.push(Promise.resolve(p).catch(() => { /* ignore */ })); },
};
async function flushCtx() {
  while (pending.length) {
    const batch = pending.splice(0);
    await Promise.all(batch);
  }
}
const BASE = 'https://shuxin.test';

async function callAt(base, env, path, { method = 'GET', body, headers } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await worker.fetch(new Request(base + path, init), env, ctx);
  // 等后台任务（旧信补索引等）跑完，测试里保持确定性
  await flushCtx();
  return res;
}
async function call(env, path, opts = {}) {
  return callAt(BASE, env, path, opts);
}

const PHOTO120 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAACgCAIAAABIaz/HAAABy0lEQVR42u3UsXECAAwEQXBZjKswGS1Qj1tw5p6cMe6CDoCRXkrYj6Xkgj1+fp1+v38OD3e+Xtw0b47/t7+Dze9DAqHfI/T5enn67Ob1G0ajQ2jrhubp3A2j0SG0VULzdOeG0egQ2pKhmZu9YTQ6hLZuaJ7O3TAaHUJbJTRPd24YjQ6hLRmaudkbRqNDaOuG5uncDaPRIbRVQvN054bR6BDakqGZm71hNDqEtm5ons7dMBodQlslNE93bhiNDqEtGZq52RtGo0No64bm6dwNo9EhtFVC83TnhtHoENqSoZmbvWE0OoS2bmiezt0wGh1CWyU0T3duGI0OoS0ZmrnZG0ajQ2jrhubp3A2j0SG0VULzdOeG0egQ2pKhmZu9YTQ6hLZuaJ7O3TAaHUJbJTRPd24YjQ6hLRmaudkbRqNDaOuG5uncDaPRIbRVQvN054bR6BDakqGZm71hNDqEtm5ons7dMBodQlslNE93bhiNDqEtGZq52RtGo0No64bm6dwNo9EhtFVC83TnhtHoENqSoZmbvWE0OoS2bmiezt0wGh1CWyU0T3duGI0OoS0ZmrnZG0ajQ2jrhubp3A2j0SG0VULzdOeG0egQ2gq7A4zDNPbXOEqSAAAAAElFTkSuQmCC';
const PHOTO1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgEpEDAABoAD1UCKP3AAAAAElFTkSuQmCC';
const PHOTO_WEBP = 'data:image/webp;base64,UklGRmwAAABXRUJQVlA4IGAAAACQBwCdASp4AKAAPm02mUmkIyKhIGgAgA2JaW7hdUlwAADuh1VJsmIdVSbJiHVUmyYh1VJsmIdVSbJiHVUmyYh1VJsmFgAA/v9EAH/8WtbhaWH/9XUZfkh89GqwUAAAAAA=';

const letterPayload = extra => JSON.stringify({
  v: 1, t: 'leaves', to: '小满', from: '阿树', m: '海边的夕阳落在你肩上。', p: '', ...extra,
});

const b64u = u8 => Buffer.from(u8).toString('base64url');
function sealedEnvelope(extra = {}) {
  return JSON.stringify({
    v: 1, enc: 1,
    s: b64u(new Uint8Array(16).fill(1)),
    i: b64u(new Uint8Array(12).fill(2)),
    d: b64u(new Uint8Array(48).fill(3)),
    ...extra,
  });
}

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
// 模拟“永久”下线前创建的旧信：letter metadata 与 meta 摘要里的 e 都是空
async function makeLegacyNeverLetter(env, extra = {}) {
  const created = await create(env, extra);
  const id = created.data.id;
  const got = await env.LETTERS.getWithMetadata('letter:' + id);
  await env.LETTERS.put('letter:' + id, got.value, { metadata: { ...got.metadata, e: null } });
  env.LETTERS.expiry.delete('letter:' + id);
  const brief = await env.LETTERS.get('meta:' + id, 'json');
  if (brief) await env.LETTERS.put('meta:' + id, JSON.stringify({ ...brief, e: null }));
  return created;
}

async function testExpires() {
  const env = makeEnv();
  for (const bad of ['2d', '', 'forever', 'never', 3600, null]) {
    const { res, data } = await create(env, {}, { expires: bad });
    await eq(res.status, 400, `非法有效期 ${JSON.stringify(bad)} 应 400`);
    await eq(data && data.error, 'bad_expires', `非法有效期 ${JSON.stringify(bad)} 错误码`);
  }
  const { res, data } = await create(env, {}, { expires: '7d' });
  await eq(res.status, 200, '合法有效期 7d 应 200');
  ok(data.expiresAt > 0, '7d 应返回具体过期时间');
  await eq((await create(env, {}, { expires: '30d' })).res.status, 200, '合法有效期 30d 应 200');
  await eq((await create(env, {}, { expires: '1d' })).res.status, 200, '合法有效期 1d 应 200');

  // 旧永久信仍能正常读取（兼容历史数据）
  const legacy = await makeLegacyNeverLetter(env);
  const read = await call(env, '/api/letters/' + legacy.data.id);
  await eq(read.status, 200, '旧永久信仍可读取');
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
    ['收件人超长', JSON.stringify({ m: 'hi', to: '名'.repeat(15) }), 400],
    ['署名超长', JSON.stringify({ m: 'hi', from: '名'.repeat(15) }), 400],
    ['收件人含换行', JSON.stringify({ m: 'hi', to: '小\n满' }), 400],
    ['署名含制表符', JSON.stringify({ m: 'hi', from: '阿\t树' }), 400],
    ['收件人含控制字符', JSON.stringify({ m: 'hi', to: 'x\u0000y' }), 400],
    ['正文超长', JSON.stringify({ m: '字'.repeat(301) }), 400],
    ['照片尺寸不对（1×1）', JSON.stringify({ m: 'hi', p: PHOTO1 }), 400],
    ['照片体积超限', JSON.stringify({ m: 'hi', p: 'data:image/png;base64,' + 'A'.repeat(300000) }), 400],
  ];
  for (const [name, payload, status] of cases) {
    const res = await call(env, '/api/letters', {
      method: 'POST', body: { payload, enc: 0, expires: '30d', theme: 'leaves' },
    });
    await eq(res.status, status, `payload 校验：${name}`);
  }

  // 边界内：14 字姓名、300 字正文、120×160 照片应通过
  const maxOk = await create(env, { to: '名'.repeat(14), from: '字'.repeat(14), m: '字'.repeat(300) });
  await eq(maxOk.res.status, 200, '14 字姓名 / 300 字正文应通过');

  // 正文按 UTF-8 字节算：14 万个汉字约 42 万字节，应 413
  const big = JSON.stringify({ m: '字'.repeat(140000) });
  const res = await call(env, '/api/letters', {
    method: 'POST', body: { payload: big, enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(res.status, 413, 'UTF-8 字节超限应 413');

  // 照片走正常 120×160 data url 应通过（PNG / WebP）
  const withPhoto = await create(env, { p: PHOTO120 });
  await eq(withPhoto.res.status, 200, '合法照片应通过');
  const webpPhoto = await create(env, { p: PHOTO_WEBP });
  await eq(webpPhoto.res.status, 200, '合法 WebP 照片应通过');

  // 普通信件的未知字段不写进 KV：按 v/t/to/from/m/p 白名单重新序列化
  const dirty = await call(env, '/api/letters', {
    method: 'POST',
    body: {
      payload: JSON.stringify({ v: 1, t: 'leaves', to: '小满', from: '阿树', m: '正文', p: '', junk: 'X'.repeat(500) }),
      enc: 0, expires: '30d', theme: 'leaves',
    },
  });
  await eq(dirty.status, 200, '带未知字段的普通信件仍可创建');
  const dirtyId = (await dirty.json()).id;
  const storedRaw = await env.LETTERS.get('letter:' + dirtyId);
  const storedObj = JSON.parse(gunzipSync(Buffer.from(new Uint8Array(storedRaw))).toString('utf8'));
  ok(Object.keys(storedObj).sort().join(',') === 'from,m,p,t,to,v', '普通信件只保存白名单字段', Object.keys(storedObj).join(','));
  ok(!JSON.stringify(storedObj).includes('junk'), '未知字段不写入 KV');
}

async function testEncryptedPayload() {
  const env = makeEnv();
  const sealed = sealedEnvelope();
  const good = await call(env, '/api/letters', {
    method: 'POST', body: { payload: sealed, enc: 1, expires: '1d', theme: 'petals' },
  });
  await eq(good.status, 200, '合法的加密信封应通过');
  const d = await good.json();
  const stored = env.LETTERS.map.get('letter:' + d.id);
  ok(stored && !stored.metadata.s, '加密信不应留正文摘要');
  await eq(stored.metadata.x, 1, '加密标记应为 1');

  const badPayloads = [
    ['缺字段', JSON.stringify({ enc: 1, s: b64u(new Uint8Array(16)) })],
    ['版本非法', sealedEnvelope({ v: 2 })],
    ['盐长度不对', sealedEnvelope({ s: b64u(new Uint8Array(8)) })],
    ['IV 长度不对', sealedEnvelope({ i: b64u(new Uint8Array(16)) })],
    ['密文过短', sealedEnvelope({ d: b64u(new Uint8Array(8)) })],
    ['字符集非法', sealedEnvelope({ d: 'not+base64/url' })],
    ['不是合法 base64url', sealedEnvelope({ s: 'abc' })],
  ];
  for (const [name, payload] of badPayloads) {
    const bad = await call(env, '/api/letters', {
      method: 'POST', body: { payload, enc: 1, expires: '1d', theme: 'petals' },
    });
    await eq(bad.status, 400, `加密信封校验：${name} 应 400`);
  }

  const mismatch = await call(env, '/api/letters', {
    method: 'POST', body: { payload: letterPayload(), enc: 1, expires: '1d', theme: 'petals' },
  });
  await eq(mismatch.status, 400, '声明加密但载荷不是信封应 400');
}

async function testViews() {
  const env = makeEnv();
  const { data } = await create(env, {}, { maxViews: 1 });
  const id = data.id;

  // 限次信在服务端交付时原子消费：第一次 GET 成功并记为 1 次，绕过页面反复 GET 也会消耗次数
  const first = await call(env, '/api/letters/' + id);
  await eq(first.status, 200, '限次信第一次 GET 应 200');
  const firstMeta = JSON.parse(decodeURIComponent(first.headers.get('x-letter-meta')));
  await eq(firstMeta.v, 1, '交付时原子计数 views=1');
  const adminRec = JSON.parse(await env.LETTERS.get('admin:meta:' + id));
  await eq(adminRec.viewCount, 1, '交付后同步 admin:meta.viewCount');
  ok(adminRec.lastAccessAt > 0, '交付后记录 admin:meta.lastAccessAt');

  const second = await call(env, '/api/letters/' + id);
  await eq(second.status, 410, 'maxViews=1 第二次 GET 应 410');
  await eq((await second.json()).error, 'limit', '超出次数错误码');
  const third = await call(env, '/api/letters/' + id);
  await eq(third.status, 410, '重复请求不能绕过次数限制');

  // /opened 对限次信不再累加，也不允许无凭证替别人烧掉次数
  const again = await call(env, '/api/letters/' + id + '/opened', { method: 'POST' });
  await eq(again.status, 410, '超出次数后 opened 返回 410');
  await eq(Number(await env.LETTERS.get('views:' + id)) || 0, 1, 'opened 不会重复增加限次信次数');

  // 不限次数的信：多次 opened 一直加
  const free = (await create(env)).data.id;
  for (let i = 0; i < 3; i++) await call(env, '/api/letters/' + free + '/opened', { method: 'POST' });
  const r = await call(env, '/api/letters/' + free + '/opened', { method: 'POST' });
  await eq((await r.json()).views, 4, '不限次数的信按次累加');
  const freeRec = JSON.parse(await env.LETTERS.get('admin:meta:' + free));
  await eq(freeRec.viewCount, 4, '多次打开后 admin:meta.viewCount 同步为 4');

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
  await eq(getManage.status, 405, '管理接口不再接受 GET 带 key');
  await eq((await getManage.json()).error, 'method_not_allowed', '管理接口 GET 错误码');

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
  // 旧永久信（有效期字段为空）：创建时没有 TTL，撤回后补 30 天 TTL
  const { data } = await makeLegacyNeverLetter(env);
  const before = env.LETTERS.expiry.get('letter:' + data.id);
  ok(before === undefined, '旧永久信没有 TTL');
  await call(env, '/api/letters/' + data.id + '/revoke', { method: 'POST', body: { key: data.key } });
  const ttl = env.LETTERS.expiry.get('letter:' + data.id);
  ok(ttl > Math.floor(Date.now() / 1000), '撤回后的旧永久信也应有 30 天 TTL');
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
  const sealed = sealedEnvelope();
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
  ok((asset.headers.get('content-security-policy') || '').includes("default-src 'self'"), '静态资源带限制型 CSP');
  ok((page.headers.get('content-security-policy') || '').includes("default-src 'self'"), '/s 页带限制型 CSP');
  const pageCsp = page.headers.get('content-security-policy') || '';
  ok(/script-src 'self' https:\/\/static\.cloudflareinsights\.com/.test(pageCsp), '公开页 script-src 只允许同源与 CF 信标');
  ok(!/script-src[^;]*unsafe-inline/.test(pageCsp), '公开页 script-src 不含 unsafe-inline');
  await eq(page.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', '/s 页带 HSTS');
  await eq(asset.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', '静态资源带 HSTS');
  await eq(page.headers.get('cross-origin-opener-policy'), 'same-origin', '/s 页带 COOP');
  await eq(asset.headers.get('cross-origin-opener-policy'), 'same-origin', '静态资源带 COOP');

  // 管理页脚本外置：页面里不再有内联脚本
  const mp = await call(env, '/m/' + data.id);
  const mpHtml = await mp.text();
  ok(mpHtml.includes('/js/manage.js?v='), '/m 页引用外置管理脚本');
  ok(!/<script>(?![^<]*src=)/.test(mpHtml), '/m 页不含内联脚本');
  await eq(mp.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', '/m 页带 HSTS');
  await eq(mp.headers.get('cross-origin-opener-policy'), 'same-origin', '/m 页带 COOP');

  // 隐私说明路由
  const privacy = await call(env, '/privacy');
  await eq(privacy.status, 200, '/privacy 应可访问');
  await eq(privacy.headers.get('content-type'), 'text/html; charset=utf-8', '/privacy 返回 HTML');
  ok((privacy.headers.get('content-security-policy') || '').includes("default-src 'self'"), '/privacy 带 CSP');
  await eq(privacy.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', '/privacy 带 HSTS');
  await eq(privacy.headers.get('cross-origin-opener-policy'), 'same-origin', '/privacy 带 COOP');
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

  // 并发创建：同一 isolate 内先占位，避免三个请求同时读到旧计数后都放行
  const env2 = makeEnv({ RATE_LIMIT: '2' });
  const mk = () => worker.fetch(new Request(BASE + '/api/letters', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: letterPayload({}), enc: 0, expires: '30d', theme: 'leaves' }),
  }), env2, ctx);
  const burst = await Promise.all([mk(), mk(), mk()]);
  await flushCtx();
  const codes = burst.map(r => r.status).sort((a, b) => a - b);
  ok(codes.filter(x => x === 200).length === 2 && codes.filter(x => x === 429).length === 1,
    '并发创建不会突破每小时上限', JSON.stringify(codes));
}


/* ---------- 管理员后台 ---------- */
const ADMIN_PASS = 'test-admin-pass-只用于本地单测';

async function sha256HexPass(password) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function pbkdf2Hash(password, iterations = 20000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256
  ));
  const b64u = bytes => Buffer.from(bytes).toString('base64url');
  return 'pbkdf2-sha256$' + iterations + '$' + b64u(salt) + '$' + b64u(bits);
}

async function adminEnv(over = {}) {
  const env = makeEnv({
    RATE_LIMIT: '500', ADMIN_EXPORT_COOLDOWN: '0', ADMIN_BATCH_COOLDOWN: '0',
    ADMIN_SESSION_SECRET: 'test-admin-session-secret-only-for-unit-tests', ...over,
  });
  if (!env.ADMIN_PASSWORD_HASH) env.ADMIN_PASSWORD_HASH = await pbkdf2Hash(ADMIN_PASS);
  return env;
}

async function loginAdmin(env, password = ADMIN_PASS, headers = {}) {
  const res = await call(env, '/admin/api/login', { method: 'POST', body: { password }, headers });
  const setCookie = res.headers.get('set-cookie') || '';
  return { res, data: await res.clone().json().catch(() => null), cookie: setCookie.split(';')[0] };
}

function adminHeaders(cookie) {
  return cookie ? { cookie } : {};
}

async function testAdminAuth() {
  const env = await adminEnv();
  const { data } = await create(env);
  const id = data.id;

  // 未登录：页面与接口都拒绝
  for (const [path, method] of [
    ['/admin', 'GET'],
    ['/admin/api/letters', 'GET'],
    ['/admin/api/stats', 'GET'],
    ['/admin/api/audit', 'GET'],
    ['/admin/api/letters/' + id, 'GET'],
    ['/admin/api/letters/' + id + '/revoke', 'POST'],
    ['/admin/api/letters/' + id + '/flag', 'POST'],
    ['/admin/api/letters/' + id + '/note', 'POST'],
    ['/admin/api/letters/' + id + '/purge', 'POST'],
    ['/admin/api/batch', 'POST'],
    ['/admin/api/export', 'GET'],
  ]) {
    const res = await call(env, path, { method, body: method === 'POST' ? { risk: 'high' } : undefined });
    await eq(res.status, 401, `未登录 ${method} ${path} 应 401`);
  }
  const loginPageRes = await call(env, '/admin');
  const html = await loginPageRes.text();
  ok(html.includes('监管后台') && !html.includes(id), '未登录只能拿到登录页，不含信件数据');
  await eq(loginPageRes.headers.get('x-robots-tag'), 'noindex, nofollow', '后台页 X-Robots-Tag');
  await eq(loginPageRes.headers.get('x-frame-options'), 'DENY', '后台页 x-frame-options');

  // 没有配置管理员凭证时登录返回 503，而不是放行
  const bare = makeEnv();
  const disabled = await loginAdmin(bare);
  await eq(disabled.res.status, 503, '未配置 ADMIN_PASSWORD_HASH 应 503');
  const barePage = await call(bare, '/admin');
  await eq(barePage.status, 401, '未配置时后台页面仍不可进');

  // 哈希格式损坏时也不放行
  const brokenEnv = makeEnv({ RATE_LIMIT: '500', ADMIN_PASSWORD_HASH: 'pbkdf2-sha256$oops' });
  await eq((await loginAdmin(brokenEnv)).res.status, 503, '损坏的密码哈希应 503');

  // 旧版无盐 SHA-256 哈希兼容路径已移除：不认识的格式按未配置处理，不能登录
  const legacyEnv = makeEnv({ RATE_LIMIT: '500', ADMIN_PASSWORD_HASH: await sha256HexPass(ADMIN_PASS) });
  await eq((await loginAdmin(legacyEnv)).res.status, 503, '旧版 SHA-256 哈希已拒绝（按未配置 503）');

  // 错误的密码不能登录 PBKDF2 配置
  const wrongPw = await loginAdmin(env, ADMIN_PASS + 'x');
  await eq(wrongPw.res.status, 401, 'PBKDF2 配置下错误密码应 401');

  // 普通管理密钥不能进后台
  const ownerTry = await call(env, '/admin/api/letters/' + id + '/revoke', {
    method: 'POST', body: { key: data.key }, headers: { cookie: 'shuxin_admin=' + data.key },
  });
  await eq(ownerTry.status, 401, 'ownerKey 不能冒充管理员会话');

  // 登录成功
  const good = await loginAdmin(env);
  await eq(good.res.status, 200, '正确密码登录应 200');
  ok(good.cookie.startsWith('shuxin_admin='), '登录应下发 HttpOnly 会话 cookie');
  const sc = good.res.headers.get('set-cookie') || '';
  ok(/HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc) && /Path=\/admin/i.test(sc), 'cookie 带 HttpOnly / SameSite / Path 限制');
  const me = await call(env, '/admin/api/stats', { headers: adminHeaders(good.cookie) });
  await eq(me.status, 200, '带会话访问后台接口应 200');

  // 退出后旧 token 立即失效（不仅是清 cookie，服务端也拒绝）
  const out = await call(env, '/admin/api/logout', { method: 'POST', body: {}, headers: adminHeaders(good.cookie) });
  await eq(out.status, 200, '退出登录应 200');
  ok(/Max-Age=0/.test(out.headers.get('set-cookie') || ''), '退出应清除 cookie');
  const afterLogout = await call(env, '/admin/api/stats', { headers: adminHeaders(good.cookie) });
  await eq(afterLogout.status, 401, '退出后旧会话 token 应 401');

  // 非法/篡改 token 拒绝
  const forged = await call(env, '/admin/api/stats', { headers: { cookie: good.cookie + 'x' } });
  await eq(forged.status, 401, '篡改会话 token 应 401');
}

async function testAdminLoginRateLimit() {
  const env = await adminEnv();
  const ip = { 'cf-connecting-ip': '203.0.113.9' };
  for (let i = 0; i < 5; i++) {
    const r = await loginAdmin(env, 'wrong-' + i, ip);
    await eq(r.res.status, 401, `第 ${i + 1} 次错密码应 401`);
  }
  const blocked = await loginAdmin(env, 'wrong-again', ip);
  await eq(blocked.res.status, 429, '连续错 5 次后应 429');
  await eq(blocked.data.error, 'rate_limited', '限流错误码');
  // 换一个 IP 还能正常登录（限流按 IP 隔离）
  const other = await loginAdmin(env, ADMIN_PASS, { 'cf-connecting-ip': '203.0.113.10' });
  await eq(other.res.status, 200, '其他 IP 不受影响');
  // 失败审计
  const audits = await call(env, '/admin/api/audit?action=admin_login_failed', { headers: adminHeaders(other.cookie) });
  const items = (await audits.json()).items;
  await eq(items.length, 3, '登录失败只在首次与达阈值时写审计，锁定窗口内不重复刷日志');
}

async function testAdminLettersAndDetail() {
  const env = await adminEnv();
  const plain = await create(env, { to: '小满', from: '阿树', m: '海边的夕阳落在你肩上。', p: PHOTO120 });
  const sealed = sealedEnvelope();
  const encRes = await call(env, '/api/letters', {
    method: 'POST', body: { payload: sealed, enc: 1, expires: '1d', theme: 'snow' },
  });
  const encId = (await encRes.json()).id;
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 列表
  const listRes = await call(env, '/admin/api/letters', { headers: H });
  await eq(listRes.status, 200, '后台列表应 200');
  const list = await listRes.json();
  await eq(list.items.length, 2, '列表应包含两封信');
  const plainRow = list.items.find(x => x.id === plain.data.id);
  const encRow = list.items.find(x => x.id === encId);
  ok(plainRow && plainRow.to === '小满' && plainRow.from === '阿树' && plainRow.snippet.includes('海边的夕阳'), '未加密信件列表带收件人/署名/摘要');
  ok(encRow && encRow.encrypted && encRow.to === '' && encRow.from === '' && encRow.snippet === '', '加密信件列表不泄露收件人/署名/摘要');
  ok(!JSON.stringify(list).includes(JSON.parse(sealed).d), '列表不含密文正文');

  // 未加密详情含正文，但照片不内嵌在详情 JSON 里，改由独立接口按需加载
  const d1Res = await call(env, '/admin/api/letters/' + plain.data.id, { headers: H });
  const d1 = await d1Res.json();
  ok(d1.body.includes('海边的夕阳落在你肩上'), '未加密详情应展示正文');
  await eq(d1.encrypted, false, '未加密标记');
  ok(d1.hasPhoto === true, '有照片标记');
  await eq(d1.photoUrl, '/admin/api/letters/' + plain.data.id + '/photo', '详情返回照片接口地址');
  ok(d1.photo === undefined, '详情不再返回完整照片 base64');
  ok(!JSON.stringify(d1).includes('data:image'), '详情 JSON 不含照片 data URL');
  await eq(d1.lastAccessAt, null, '未打开时最近打开为空');

  // 照片接口：需要登录、返回图片二进制
  const noAuthPhoto = await call(env, d1.photoUrl);
  await eq(noAuthPhoto.status, 401, '照片接口未登录应 401');
  const photoRes = await call(env, d1.photoUrl, { headers: H });
  await eq(photoRes.status, 200, '照片接口登录后应 200');
  await eq(photoRes.headers.get('content-type'), 'image/png', '照片接口返回图片类型');
  ok((await photoRes.arrayBuffer()).byteLength > 0, '照片接口返回图片内容');

  // 加密详情不解密、不返回正文/密文
  const encDetailRes = await call(env, '/admin/api/letters/' + encId, { headers: H });
  const d2 = await encDetailRes.json();
  await eq(d2.encrypted, true, '加密详情 encrypted=true');
  await eq(d2.body, null, '加密详情不展示正文');
  await eq(d2.hasCiphertext, true, '加密详情说明密文存在');
  ok(!JSON.stringify(d2).includes('SECRET_CIPHERTEXT'), '加密详情不返回密文内容');
  ok(d2.message.includes('已加密'), '加密详情给出提示');
  await eq(d2.hasPhoto, false, '加密详情不暴露照片');
  await eq(d2.photoUrl, null, '加密详情不提供照片接口');
  await eq((await call(env, '/admin/api/letters/' + encId + '/photo', { headers: H })).status, 404, '加密信照片接口 404');

  // 打开一次后详情里的打开次数与最近打开时间同步
  await call(env, '/api/letters/' + plain.data.id + '/opened', { method: 'POST' });
  const d3 = await (await call(env, '/admin/api/letters/' + plain.data.id, { headers: H })).json();
  await eq(d3.viewCount, 1, '详情显示同步后的打开次数');
  ok(d3.lastAccessAt > 0, '详情显示最近打开时间');

  // 公开页面/管理接口不泄露后台字段（风险/备注）
  await call(env, '/admin/api/letters/' + plain.data.id + '/flag', { method: 'POST', body: { risk: 'high' }, headers: H });
  await call(env, '/admin/api/letters/' + plain.data.id + '/note', { method: 'POST', body: { note: '内部备注-不能外泄' }, headers: H });
  const page = await (await call(env, '/s/' + plain.data.id)).text();
  const pub = await (await call(env, '/api/letters/' + plain.data.id)).text();
  const meta = (await call(env, '/api/letters/' + plain.data.id)).headers.get('x-letter-meta') || '';
  const ownerM = await (await call(env, '/api/letters/' + plain.data.id + '/manage', { method: 'POST', body: { key: plain.data.key } })).text();
  ok(!page.includes('内部备注') && !page.includes('high') && !page.includes('flagged'), '公开页面不泄露风险/备注');
  ok(!ownerM.includes('内部备注') && !ownerM.includes('risk'), '写信人管理接口不泄露风险/备注');
  ok(!decodeURIComponent(meta).includes('risk') && !pub.includes('内部备注'), '公开读取不泄露后台字段');
}

async function testAdminRevokeFlagNoteAudit() {
  const env = await adminEnv();
  const { data } = await create(env);
  const id = data.id;
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 标记风险 + 备注
  const flagged = await call(env, '/admin/api/letters/' + id + '/flag', {
    method: 'POST', body: { risk: 'high' }, headers: H,
  });
  await eq(flagged.status, 200, '标记风险应 200');
  const badRisk = await call(env, '/admin/api/letters/' + id + '/flag', {
    method: 'POST', body: { risk: 'extreme' }, headers: H,
  });
  await eq(badRisk.status, 400, '非法风险等级应 400');

  const noted = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', body: { note: '含违规内容，已核实' }, headers: H,
  });
  await eq(noted.status, 200, '保存备注应 200');
  const longNote = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', body: { note: 'x'.repeat(1001) }, headers: H,
  });
  await eq(longNote.status, 400, '超长备注应 400');

  const detail = await (await call(env, '/admin/api/letters/' + id, { headers: H })).json();
  await eq(detail.risk, 'high', '详情反映风险等级');
  await eq(detail.adminNote, '含违规内容，已核实', '详情反映后台备注');
  ok(detail.flaggedAt > 0, '记录风险标记时间');

  // 管理员撤回 → 公开短链 revoked
  const rev = await call(env, '/admin/api/letters/' + id + '/revoke', { method: 'POST', body: {}, headers: H });
  await eq(rev.status, 200, '管理员撤回应 200');
  const pub = await call(env, '/api/letters/' + id);
  await eq(pub.status, 410, '管理员撤回后公开短链 410');
  await eq((await pub.json()).error, 'revoked', '公开短链错误码 revoked');
  const ownerRead = await call(env, '/api/letters/' + id + '/opened', { method: 'POST' });
  await eq(ownerRead.status, 410, '撤回后打开上报也 410');

  // 撤回旧永久信也有 TTL
  const never = await makeLegacyNeverLetter(env);
  await call(env, '/admin/api/letters/' + never.data.id + '/revoke', { method: 'POST', body: {}, headers: H });
  ok(env.LETTERS.expiry.get('letter:' + never.data.id) > Math.floor(Date.now() / 1000), '管理员撤回旧永久信也设 30 天 TTL');

  // 审计日志：撤回、标记风险、添加备注都在
  const auditRes = await call(env, '/admin/api/audit?limit=100', { headers: H });
  await eq(auditRes.status, 200, '审计日志接口应 200');
  const items = (await auditRes.json()).items;
  const acts = items.map(x => x.action);
  ok(acts.includes('admin_login_success'), '审计含登录成功');
  ok(acts.includes('letter_flagged'), '审计含标记风险');
  ok(acts.includes('note_added'), '审计含添加备注');
  ok(acts.includes('letter_revoked_by_admin'), '审计含管理员撤回');
  const revAudit = items.find(x => x.action === 'letter_revoked_by_admin' && x.letterId === id);
  ok(revAudit && revAudit.result === 'ok' && revAudit.admin === 'admin' && revAudit.time > 0, '审计记录含操作人/结果/时间');
  const filtered = await (await call(env, '/admin/api/audit?letterId=' + id, { headers: H })).json();
  ok(filtered.items.every(x => x.letterId === id), '审计可按信件 ID 过滤');
  const byAction = await (await call(env, '/admin/api/audit?action=note_added', { headers: H })).json();
  ok(byAction.items.length >= 1 && byAction.items.every(x => x.action === 'note_added'), '审计可按操作类型过滤');

  // 摘要字段放在 KV metadata 里，正文条目丢失也能从 metadata 读出列表
  const auditKeys = [...env.LETTERS.map.keys()].filter(k => k.startsWith('audit:'));
  const noteKey = auditKeys.find(k => {
    const e = env.LETTERS.map.get(k);
    return e.metadata && e.metadata.a === 'note_added';
  });
  ok(noteKey && env.LETTERS.map.get(noteKey).metadata.d.includes('含违规内容'), '审计 metadata 带摘要字段');
  if (noteKey) env.LETTERS.map.get(noteKey).value = null;
  const fromMeta = await (await call(env, '/admin/api/audit?action=note_added', { headers: H })).json();
  ok(fromMeta.items.some(x => (x.detail || '').includes('含违规内容')), '审计列表优先从 metadata 读取摘要');
}

async function testAdminFiltersAndStats() {
  const env = await adminEnv();
  const a = await create(env, { to: '小满', from: '阿树', m: '夕阳' }, { theme: 'maple' });
  const b = await create(env, { to: '阿橙', from: '阿树', m: '初雪' }, { theme: 'snow' });
  const sealed = sealedEnvelope();
  const encId = (await (await call(env, '/api/letters', {
    method: 'POST', body: { payload: sealed, enc: 1, expires: '7d', theme: 'wave' },
  })).json()).id;
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  const byTo = await (await call(env, '/admin/api/letters?to=小满', { headers: H })).json();
  ok(byTo.items.length === 1 && byTo.items[0].id === a.data.id, '按收件人筛选');
  const byFrom = await (await call(env, '/admin/api/letters?from=' + encodeURIComponent('阿树'), { headers: H })).json();
  await eq(byFrom.items.length, 2, '按署名筛选');
  const byTheme = await (await call(env, '/admin/api/letters?theme=wave', { headers: H })).json();
  ok(byTheme.items.length === 1 && byTheme.items[0].id === encId, '按主题筛选');
  const byEnc = await (await call(env, '/admin/api/letters?encrypted=1', { headers: H })).json();
  ok(byEnc.items.length === 1 && byEnc.items[0].id === encId, '按是否加密筛选');
  const byQ = await (await call(env, '/admin/api/letters?q=初雪', { headers: H })).json();
  ok(byQ.items.length === 1 && byQ.items[0].id === b.data.id, '按关键词搜索摘要');
  const byIdQ = await (await call(env, '/admin/api/letters?q=' + a.data.id, { headers: H })).json();
  ok(byIdQ.items.length === 1 && byIdQ.items[0].id === a.data.id, '按 ID 搜索');

  await call(env, '/admin/api/letters/' + b.data.id + '/flag', { method: 'POST', body: { risk: 'high' }, headers: H });
  await call(env, '/admin/api/letters/' + b.data.id + '/revoke', { method: 'POST', body: {}, headers: H });
  const byRisk = await (await call(env, '/admin/api/letters?risk=high', { headers: H })).json();
  ok(byRisk.items.length === 1 && byRisk.items[0].id === b.data.id, '按风险等级筛选');
  const byRev = await (await call(env, '/admin/api/letters?status=revoked', { headers: H })).json();
  ok(byRev.items.length === 1 && byRev.items[0].status === 'revoked', '按撤回状态筛选');
  const byNormal = await (await call(env, '/admin/api/letters?status=normal', { headers: H })).json();
  await eq(byNormal.items.length, 2, '按正常状态筛选');

  // 时间筛选（现在之前都有）
  const now = Math.floor(Date.now() / 1000);
  const bySince = await (await call(env, '/admin/api/letters?since=' + (now - 3600), { headers: H })).json();
  await eq(bySince.items.length, 3, '按创建时间筛选');
  const byFuture = await (await call(env, '/admin/api/letters?since=' + (now + 3600), { headers: H })).json();
  await eq(byFuture.items.length, 0, '未来时间筛选为空');

  // 统计
  const stats = await (await call(env, '/admin/api/stats', { headers: H })).json();
  await eq(stats.total, 3, '统计总数');
  await eq(stats.plain, 2, '统计未加密数');
  await eq(stats.encrypted, 1, '统计加密数');
  await eq(stats.revoked, 1, '统计撤回数');
  await eq(stats.highRisk, 1, '统计高风险数');
  ok(stats.latestCreated > 0, '统计最近创建时间');
  // 打开一次后最近访问时间更新
  await call(env, '/api/letters/' + a.data.id + '/opened', { method: 'POST' });
  const stats2 = await (await call(env, '/admin/api/stats', { headers: H })).json();
  ok(stats2.latestAccessed > 0, '统计最近访问时间');
}

async function testAdminLegacyAndPagination() {
  const env = await adminEnv();

  // 旧信：没有 admin:meta / admin:idx，后台详情与列表都不报错
  const legacy = await create(env, { to: '旧人', from: '旧树', m: '旧信正文' });
  const lid = legacy.data.id;
  env.LETTERS.map.delete('admin:meta:' + lid);
  for (const k of [...env.LETTERS.map.keys()]) if (k.startsWith('admin:idx:') && k.endsWith(':' + lid)) env.LETTERS.map.delete(k);
  await env.LETTERS.delete('admin:booted');

  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  const detail = await call(env, '/admin/api/letters/' + lid, { headers: H });
  await eq(detail.status, 200, '旧信详情不报错');
  const dj = await detail.json();
  ok(dj.body === '旧信正文' && dj.to === '旧人' && dj.from === '旧树', '旧信详情回退到原 metadata');
  await eq(dj.risk, 'none', '旧信默认风险 none');
  await eq(dj.adminNote, '', '旧信默认备注为空');

  // 第一次列表/总览不等待补建，先返回 indexing:true，后台在 waitUntil 里补
  const firstListRes = await call(env, '/admin/api/letters', { headers: H });
  await eq(firstListRes.status, 200, '旧信后台列表不报错');
  const firstList = await firstListRes.json();
  await eq(firstList.indexing, true, '首次后台列表标记 indexing=true 而非阻塞等待');
  await flushCtx();

  const list = await (await call(env, '/admin/api/letters', { headers: H })).json();
  ok(list.items.some(x => x.id === lid), '后台补索引完成后旧信可列出');
  await eq(list.indexing, false, '补建完成后 indexing=false');
  ok(await env.LETTERS.get('admin:meta:' + lid), '补索引后写入 admin:meta');
  ok(await env.LETTERS.get('admin:booted'), '写 admin:booted 标记');

  // 手动补建接口也是异步启动；GET 可查进度
  env.LETTERS.map.delete('admin:meta:' + lid);
  for (const k of [...env.LETTERS.map.keys()]) if (k.startsWith('admin:idx:') && k.endsWith(':' + lid)) env.LETTERS.map.delete(k);
  const startRes = await call(env, '/admin/api/backfill', { method: 'POST', body: {}, headers: H });
  await eq(startRes.status, 200, '手动补建应返回 200');
  const startJson = await startRes.json();
  await eq(startJson.started, true, '手动补建立即返回 started=true');
  await flushCtx();
  ok(await env.LETTERS.get('admin:meta:' + lid), '手动补建后重建 admin:meta');
  const st = await (await call(env, '/admin/api/backfill', { headers: H })).json();
  await eq(st.done, true, '补建状态接口返回 done=true');

  // 分页：新建 25 封，10 条一页，按创建时间倒序且不重不漏
  for (let i = 0; i < 25; i++) {
    await create(env, { to: '分页' + i, from: '测试', m: '第 ' + i + ' 封' });
  }
  // 为了保证时间戳可区分，给 index key 时间戳按顺序补一下（KV 只有秒级）
  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const q = '/admin/api/letters?limit=10&from=' + encodeURIComponent('测试') + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const page = await (await call(env, q, { headers: H })).json();
    ok(page.items.length <= 10 || pages === 0, '每页不超过 limit');
    for (const it of page.items) seen.push(it.id);
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 10);
  await eq(seen.length, 25, '分页遍历拿全 25 封');
  await eq(new Set(seen).size, 25, '分页无重复');
  await eq(pages, 3, '25 条 10 条一页应为 3 页');
  // 时间倒序（同一秒内不强行断言顺序，只检查相邻时间不增）
  for (let i = 1; i < seen.length; i++) {
    const prev = (await call(env, '/admin/api/letters/' + seen[i - 1], { headers: H }));
    const cur = (await call(env, '/admin/api/letters/' + seen[i], { headers: H }));
    const pj = await prev.json(), cj = await cur.json();
    ok(pj.createdAt >= cj.createdAt, '列表按创建时间倒序');
  }
}

async function testAdminBatchAndExport() {
  const env = await adminEnv();
  const a = await create(env, { to: '小满,阿树', from: '阿树', m: '批量一' });
  const b = await create(env, { to: '阿橙', from: '阿树', m: '批量二' });
  const c = await create(env, { to: '=1+1', from: '阿树', m: '批量三' }, { theme: 'snow' });
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);
  const ids = [a.data.id, b.data.id];

  // 批量标记风险 + 逐条审计 + 汇总审计
  const flag = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'flag', risk: 'high', ids } });
  await eq(flag.status, 200, '批量标记风险应 200');
  const fdata = await flag.json();
  await eq(fdata.okCount, 2, '批量标记风险成功 2 封');
  await eq(fdata.failCount, 0, '批量标记风险失败 0 封');
  ok(JSON.parse(await env.LETTERS.get('admin:meta:' + a.data.id)).risk === 'high', '批量标记风险写入 admin:meta');
  const flaggedAudits = (await (await call(env, '/admin/api/audit?action=letter_flagged&limit=100', { headers: H })).json()).items;
  ok(flaggedAudits.some(x => x.letterId === a.data.id) && flaggedAudits.some(x => x.letterId === b.data.id), '批量操作逐条写审计');
  const batchAudit = (await (await call(env, '/admin/api/audit?action=batch_completed', { headers: H })).json()).items;
  ok(batchAudit.length >= 1 && batchAudit[0].detail.includes('ok=2'), '批量操作写汇总审计');

  // 批量追加备注（保留原备注）
  await call(env, '/admin/api/letters/' + a.data.id + '/note', { method: 'POST', headers: H, body: { note: '原备注' } });
  const noteRes = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'note', note: '批量备注', ids } });
  await eq((await noteRes.json()).okCount, 2, '批量备注成功 2 封');
  const aMeta = JSON.parse(await env.LETTERS.get('admin:meta:' + a.data.id));
  ok(aMeta.adminNote.includes('原备注') && aMeta.adminNote.includes('批量备注'), '批量备注追加不覆盖原备注');
  const bMeta = JSON.parse(await env.LETTERS.get('admin:meta:' + b.data.id));
  await eq(bMeta.adminNote, '批量备注', '无原备注时直接写入');

  // 批量审核
  const rv = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'review', ids } });
  await eq((await rv.json()).okCount, 2, '批量审核成功 2 封');
  ok(JSON.parse(await env.LETTERS.get('admin:meta:' + a.data.id)).reviewedAt > 0, '批量审核写入 reviewedAt');

  // 撤销审核：单封接口支持 reviewed:false，批量也支持 reviewed:false
  const unrv = await call(env, '/admin/api/letters/' + a.data.id + '/review', { method: 'POST', headers: H, body: { reviewed: false } });
  await eq(unrv.status, 200, '撤销审核接口应 200');
  ok(JSON.parse(await env.LETTERS.get('admin:meta:' + a.data.id)).reviewedAt === null, '撤销审核清空 reviewedAt');
  const unAudit = (await (await call(env, '/admin/api/audit?action=letter_reviewed&letterId=' + a.data.id, { headers: H })).json()).items;
  ok(unAudit.some(x => x.detail.includes('unreviewed')), '撤销审核写入 unreviewed 审计');
  const batchUnrv = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'review', reviewed: false, ids: [b.data.id] } });
  await eq((await batchUnrv.json()).okCount, 1, '批量撤销审核成功');
  ok(JSON.parse(await env.LETTERS.get('admin:meta:' + b.data.id)).reviewedAt === null, '批量撤销审核清空 reviewedAt');

  // 批量撤回
  const rev = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'revoke', ids } });
  await eq((await rev.json()).okCount, 2, '批量撤回成功 2 封');
  await eq((await call(env, '/api/letters/' + a.data.id)).status, 410, '批量撤回后短链 410');

  // 混合不存在 ID：成功/失败分别统计，结果逐项返回
  const mixed = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'flag', risk: 'low', ids: [c.data.id, 'zzzzzzzz'] } });
  const md = await mixed.json();
  await eq(md.okCount, 1, '混合批量操作成功 1 封');
  await eq(md.failCount, 1, '混合批量操作失败 1 封');
  ok(md.results.some(x => x.id === 'zzzzzzzz' && !x.ok && x.error === 'not_found'), '批量结果逐项返回失败原因');

  // 参数校验
  for (const [name, body] of [
    ['未知动作', { action: 'delete_all', ids }],
    ['空 ids', { action: 'flag', risk: 'high', ids: [] }],
    ['非法 id', { action: 'flag', risk: 'high', ids: ['../bad'] }],
    ['超过 100 封', { action: 'flag', risk: 'high', ids: Array.from({ length: 101 }, (_, i) => 'id' + String(i).padStart(6, '0')) }],
    ['非法风险', { action: 'flag', risk: 'urgent', ids }],
    ['空备注', { action: 'note', note: '   ', ids }],
  ]) {
    const res = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body });
    await eq(res.status, 400, `批量参数校验：${name} 应 400`);
  }

  // 导出 JSON：只含元数据字段，不带正文/照片
  const expJ = await call(env, '/admin/api/export?format=json', { headers: H });
  await eq(expJ.status, 200, '导出 JSON 应 200');
  ok((expJ.headers.get('content-disposition') || '').includes('attachment'), '导出带 attachment');
  const expData = await expJ.json();
  ok(expData.count === 3 && expData.items.length === 3, '导出 JSON 含 3 封信');
  ok(expData.items.every(x => !('body' in x) && !('photo' in x) && !('photoUrl' in x)), '导出只含元数据，不含正文与照片');
  const exportAudits = (await (await call(env, '/admin/api/audit?action=data_exported', { headers: H })).json()).items;
  ok(exportAudits.length >= 1, '导出写审计日志');

  // 导出 CSV：筛选生效、带 BOM、防公式注入
  const expC = await call(env, '/admin/api/export?format=csv&theme=snow', { headers: H });
  await eq(expC.status, 200, '导出 CSV 应 200');
  ok((expC.headers.get('content-type') || '').includes('text/csv'), '导出 CSV content-type');
  const csvBuf = new Uint8Array(await expC.arrayBuffer());
  ok(csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf, 'CSV 带 UTF-8 BOM');
  const csv = new TextDecoder().decode(csvBuf);
  ok(csv.includes('id,createdAt'), 'CSV 含表头');
  ok(csv.includes(c.data.id), 'CSV 按筛选导出目标信');
  ok(!csv.includes(a.data.id), 'CSV 筛选掉其他主题');
  ok(csv.includes("'=1+1"), 'CSV 防公式注入字段带前缀');
  await eq((await call(env, '/admin/api/export?format=xml', { headers: H })).status, 400, '导出格式非法应 400');

  // 单封物理清理
  const single = await create(env, { to: '待清理', from: '阿树', m: '清理测试' });
  const pr = await call(env, '/admin/api/letters/' + single.data.id + '/purge', { method: 'POST', headers: H, body: {} });
  await eq(pr.status, 200, '单封物理清理应 200');
  ok(!(await env.LETTERS.get('letter:' + single.data.id)), '物理清理删除 letter');
  ok(!(await env.LETTERS.get('admin:meta:' + single.data.id)), '物理清理删除 admin:meta');
  ok(!(await env.LETTERS.get('meta:' + single.data.id)), '物理清理删除 meta');
  ok(!(await env.LETTERS.get('views:' + single.data.id)), '物理清理删除 views');
  ok(![...env.LETTERS.map.keys()].some(k => k.startsWith('admin:idx:') && k.endsWith(':' + single.data.id)), '物理清理删除索引 key');
  await eq((await call(env, '/api/letters/' + single.data.id)).status, 404, '物理清理后短链 404');
  const purgeAudit = (await (await call(env, '/admin/api/audit?letterId=' + single.data.id, { headers: H })).json()).items;
  ok(purgeAudit.some(x => x.action === 'letter_purged'), '物理清理写审计');
  await eq((await call(env, '/admin/api/letters/' + single.data.id + '/purge', { method: 'POST', headers: H, body: {} })).status, 404, '重复清理返回 404');

  // 批量物理清理
  const bp = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'purge', ids: [c.data.id] } });
  await eq((await bp.json()).okCount, 1, '批量物理清理成功 1 封');
  ok(!(await env.LETTERS.get('letter:' + c.data.id)), '批量物理清理删除 letter');
  ok(![...env.LETTERS.map.keys()].some(k => k.startsWith('admin:idx:') && k.endsWith(':' + c.data.id)), '批量物理清理删除索引 key');
}

async function testAdminHardening() {
  const env = await adminEnv();
  const a = await create(env, { to: '小满', from: '阿树', m: '加固一', p: PHOTO120 });
  const b = await create(env, { to: '阿橙', from: '阿树', m: '加固二' }, { theme: 'snow' });
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 导出审计记录筛选条件
  await call(env, '/admin/api/export?format=csv&to=' + encodeURIComponent('阿橙') + '&theme=snow', { headers: H });
  let exAudits = (await (await call(env, '/admin/api/audit?action=data_exported', { headers: H })).json()).items;
  const shortAudit = exAudits.find(x => x.detail.includes('filters=to=阿橙&theme=snow'));
  ok(!!shortAudit, '导出审计记录筛选条件（filters=）', exAudits[0] && exAudits[0].detail);

  // 条件太长放不进 detail：写 filter_hash= 并另存完整条件记录
  const longQ = 'a'.repeat(64), longTo = 'b'.repeat(32), longFrom = 'c'.repeat(32);
  await call(env, '/admin/api/export?format=json&q=' + longQ + '&to=' + longTo + '&from=' + longFrom + '&theme=snow', { headers: H });
  exAudits = (await (await call(env, '/admin/api/audit?action=data_exported', { headers: H })).json()).items;
  const longAudit = exAudits.find(x => x.detail.includes('filter_hash='));
  const longDetail = (longAudit && longAudit.detail) || '';
  ok(longDetail.includes('filter_hash='), '导出筛选条件过长时写入 filter_hash=');
  const hash = (longDetail.match(/filter_hash=([a-f0-9]+)/) || [])[1];
  const savedFilter = hash ? await env.LETTERS.get('exportfilter:' + hash) : null;
  ok(!!savedFilter && savedFilter.includes('q=' + longQ) && savedFilter.includes('to=' + longTo) && savedFilter.includes('theme=snow'),
    '导出筛选条件过长时另存完整条件记录');

  // 批量备注合并超长：保留旧备注，不裁切
  const oldNote = '旧'.repeat(980);
  await call(env, '/admin/api/letters/' + a.data.id + '/note', { method: 'POST', headers: H, body: { note: oldNote } });
  const append = await call(env, '/admin/api/batch', {
    method: 'POST', headers: H, body: { action: 'note', note: '新'.repeat(50), ids: [a.data.id, b.data.id] },
  });
  const ad = await append.json();
  ok(ad.okCount === 1 && ad.failCount === 1, '批量备注合并超长只拒绝超长项');
  ok(ad.results.some(x => x.id === a.data.id && !x.ok && x.error === 'note_too_long'), '批量备注超长返回 note_too_long');
  ok(JSON.parse(await env.LETTERS.get('admin:meta:' + a.data.id)).adminNote === oldNote, '批量备注超长时不裁切旧备注');
  ok(JSON.parse(await env.LETTERS.get('admin:meta:' + b.data.id)).adminNote === '新'.repeat(50), '批量备注正常项照常写入');

  // 缺 createdAt 的旧信：按 admin:idx: 前缀扫描，删掉末尾匹配 ID 的旧索引
  const ghostId = 'ghost123';
  await env.LETTERS.put('letter:' + ghostId, new Uint8Array([1]), { metadata: { t: 'leaves', e: 0, x: 0, r: 0 } });
  await env.LETTERS.put('meta:' + ghostId, JSON.stringify({ t: 'leaves' }));
  await env.LETTERS.put('admin:idx:0000000001:' + ghostId, '', { metadata: { i: ghostId, c: 0 } });
  const gp = await call(env, '/admin/api/letters/' + ghostId + '/purge', { method: 'POST', headers: H, body: {} });
  await eq(gp.status, 200, '缺 createdAt 的旧信可以物理清理');
  ok(![...env.LETTERS.map.keys()].some(k => k.startsWith('admin:idx:') && k.endsWith(':' + ghostId)),
    '缺 createdAt 的旧信也能按前缀扫描清掉旧索引');

  // 最近访问的恰好被清理：全局 admin:lastAccess 不残留
  await call(env, '/api/letters/' + a.data.id + '/opened', { method: 'POST' });
  const stBefore = await (await call(env, '/admin/api/stats', { headers: H })).json();
  ok(stBefore.latestAccessed > 0, '打开后统计有最近访问时间');
  await call(env, '/admin/api/letters/' + a.data.id + '/purge', { method: 'POST', headers: H, body: {} });
  ok(!(await env.LETTERS.get('admin:lastAccess')) && !(await env.LETTERS.get('admin:lastAccessId')),
    '清理最近打开的信后一并清除全局访问标记');
  const stAfter = await (await call(env, '/admin/api/stats', { headers: H })).json();
  await eq(stAfter.latestAccessed, null, '清理后统计不再残留旧访问时间');

  // 审计写入失败自动重试一次
  const origPut = env.LETTERS.put.bind(env.LETTERS);
  let auditFails = 1;
  env.LETTERS.put = async (k, v, o) => {
    if (String(k).startsWith('audit:') && auditFails > 0) { auditFails--; throw new Error('kv down'); }
    return origPut(k, v, o);
  };
  const flagRes = await call(env, '/admin/api/letters/' + b.data.id + '/flag', {
    method: 'POST', headers: H, body: { risk: 'low' },
  });
  await eq(flagRes.status, 200, '审计首次写入失败后自动重试');
  await eq(auditFails, 0, '审计重试确实发生过');
  const retried = await (await call(env, '/admin/api/audit?action=letter_flagged&letterId=' + b.data.id, { headers: H })).json();
  ok(retried.items.some(x => x.letterId === b.data.id), '重试成功后审计落库');

  // 审计持续失败：导出与物理清理返回失败，普通操作仍可用
  env.LETTERS.put = async (k, v, o) => {
    if (String(k).startsWith('audit:')) throw new Error('kv down');
    return origPut(k, v, o);
  };
  const expFail = await call(env, '/admin/api/export?format=json', { headers: H });
  await eq(expFail.status, 500, '导出审计写入失败应返回 500');
  await eq((await expFail.json()).error, 'audit_failed', '导出审计失败错误码 audit_failed');
  const purgeFail = await call(env, '/admin/api/letters/' + b.data.id + '/purge', { method: 'POST', headers: H, body: {} });
  await eq(purgeFail.status, 500, '物理清理审计写入失败应返回 500');
  ok(!!(await env.LETTERS.get('letter:' + b.data.id)), '审计失败时物理清理不执行');
  const bpFail = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'purge', ids: [b.data.id] } });
  const bpd = await bpFail.json();
  ok(bpd.failCount === 1 && bpd.results[0].error === 'audit_failed', '批量物理清理审计失败逐项返回 audit_failed');
  ok(!!(await env.LETTERS.get('letter:' + b.data.id)), '批量清理审计失败时也不删除');
  const bfFail = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'flag', risk: 'high', ids: [b.data.id] } });
  const bfd = await bfFail.json();
  ok(bfd.failCount === 1 && bfd.results[0].error === 'audit_failed', '批量非清理操作审计失败也返回 audit_failed');
  const flagFail = await call(env, '/admin/api/letters/' + b.data.id + '/flag', {
    method: 'POST', headers: H, body: { risk: 'high' },
  });
  await eq(flagFail.status, 200, '普通标记操作审计失败不影响主操作');
  env.LETTERS.put = origPut;
}

async function testAdminCooldownAndIndex() {
  const env = await adminEnv({ ADMIN_EXPORT_COOLDOWN: '30', ADMIN_BATCH_COOLDOWN: '5' });
  const a = await create(env, { to: '冷却', from: '阿树', m: '冷却测试' }, { maxViews: 3 });
  const id = a.data.id;

  // 索引 metadata 带上最大打开次数
  const idxEntry = [...env.LETTERS.map.entries()].find(([k]) => k.startsWith('admin:idx:') && k.endsWith(':' + id));
  ok(idxEntry && idxEntry[1].metadata && idxEntry[1].metadata.m === 3, '索引 metadata 带最大打开次数');

  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 导出冷却：首次放行，连续第二次 429 并写审计
  const e1 = await call(env, '/admin/api/export?format=json', { headers: H });
  await eq(e1.status, 200, '首次导出放行');
  const e2 = await call(env, '/admin/api/export?format=json', { headers: H });
  await eq(e2.status, 429, '同一会话连续导出应 429');
  const e2d = await e2.json();
  await eq(e2d.error, 'rate_limited', '导出冷却错误码 rate_limited');
  ok(e2d.retryAfter > 0 && e2d.retryAfter <= 30, '导出冷却返回 retryAfter');
  ok(Number(e2.headers.get('retry-after')) > 0, '导出冷却带 Retry-After 头');
  const exAudit = (await (await call(env, '/admin/api/audit?action=data_exported&limit=20', { headers: H })).json()).items;
  ok(exAudit.some(x => x.result === 'rate_limited'), '被限流拒绝的导出写入审计');
  const badExp = await call(env, '/admin/api/export?format=xml', { headers: H });
  await eq(badExp.status, 400, '导出格式非法仍 400');
  const exAudit2 = (await (await call(env, '/admin/api/audit?action=data_exported&limit=20', { headers: H })).json()).items;
  ok(exAudit2.some(x => x.result === 'rejected'), '被拒绝的导出请求写入审计');

  // 批量冷却：首次放行，连续第二次 429 并写审计
  const b1 = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'flag', risk: 'low', ids: [id] } });
  await eq(b1.status, 200, '首次批量操作放行');
  const b2 = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'flag', risk: 'high', ids: [id] } });
  await eq(b2.status, 429, '同一会话连续批量操作应 429');
  const b2d = await b2.json();
  await eq(b2d.error, 'rate_limited', '批量冷却错误码 rate_limited');
  ok(b2d.retryAfter > 0 && b2d.retryAfter <= 5, '批量冷却返回 retryAfter');
  const bAudit = (await (await call(env, '/admin/api/audit?action=batch_completed&limit=20', { headers: H })).json()).items;
  ok(bAudit.some(x => x.result === 'rate_limited'), '被限流拒绝的批量操作写入审计');
  const bad = await call(env, '/admin/api/batch', { method: 'POST', headers: H, body: { action: 'nope', ids: [id] } });
  await eq(bad.status, 400, '非法批量动作仍 400');
  const bAudit2 = (await (await call(env, '/admin/api/audit?action=batch_completed&limit=20', { headers: H })).json()).items;
  ok(bAudit2.some(x => x.result === 'rejected'), '被拒绝的批量请求写入审计');

  // 冷却按会话隔离：重新登录的新会话不受旧会话限制
  const { cookie: cookie2 } = await loginAdmin(env);
  const H2 = adminHeaders(cookie2);
  const e3 = await call(env, '/admin/api/export?format=json', { headers: H2 });
  await eq(e3.status, 200, '新会话不受旧会话导出冷却限制');
}

async function testAdminXssAndLeak() {
  const env = await adminEnv();
  const evil = '<img src=x onerror=alert(1)>';
  const payload = JSON.stringify({ v: 1, t: 'leaves', to: '<b>x</b>', from: '" onx="y', m: evil + ' 正文' });
  const created = await (await call(env, '/api/letters', {
    method: 'POST', body: { payload, enc: 0, expires: '30d', theme: 'leaves' },
  })).json();
  const id = created.id;
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 后台页面本身是静态壳：不内嵌任何信件数据，数据全靠 textContent 渲染
  const pageRes = await call(env, '/admin', { headers: H });
  await eq(pageRes.status, 200, '登录后 /admin 应 200');
  const pageHtml = await pageRes.text();
  ok(!pageHtml.includes(evil), '后台页面不内嵌未转义的用户内容');
  ok(!pageHtml.includes('innerHTML'), '后台页面不使用 innerHTML 注入数据');
  ok(pageHtml.includes('textContent'), '后台页面用 textContent 渲染');
  await eq(pageRes.headers.get('x-robots-tag'), 'noindex, nofollow', '后台页带 noindex, nofollow');
  await eq(pageRes.headers.get('cross-origin-opener-policy'), 'same-origin', '后台页带 COOP');
  const csp = pageRes.headers.get('content-security-policy') || '';
  ok(csp.includes('default-src') && csp.includes('nonce-'), '后台页带 CSP 与脚本 nonce');
  // 普通信件页面没有管理员入口
  const plainPage = await (await call(env, '/s/' + id)).text();
  ok(!plainPage.includes('/admin'), '公开信件页不出现后台路径');
  const home = await (await call(env, '/')).text();
  ok(!home.includes('/admin') && !home.includes('ADMIN_PASSWORD'), '公开静态页不含后台信息');

  // 接口返回原始字符串（前端 textContent 渲染），且不把 HTML 当页面返回
  const detail = await (await call(env, '/admin/api/letters/' + id, { headers: H })).json();
  ok(typeof detail.body === 'string' && detail.body.includes(evil), '详情原样返回字符串，由前端安全渲染');
  await eq((await call(env, '/admin/api/letters/' + id)).headers.get('content-type'), 'application/json; charset=utf-8', '后台接口只返回 JSON');
}

async function testAdminReviewedFilterAndNoteModes() {
  const env = await adminEnv();
  const plain = await create(env, { to: '甲', from: '乙', m: '审核筛选测试' });
  const sealed = sealedEnvelope();
  const encId = (await (await call(env, '/api/letters', {
    method: 'POST', body: { payload: sealed, enc: 1, expires: '30d', theme: 'wave' },
  })).json()).id;
  const id = plain.data.id;
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 单条备注默认追加，与批量备注保持一致
  await call(env, '/admin/api/letters/' + id + '/note', { method: 'POST', headers: H, body: { note: '第一条备注' } });
  const second = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', headers: H, body: { note: '第二条备注' },
  });
  await eq(second.status, 200, '单条备注默认追加应 200');
  let meta = JSON.parse(await env.LETTERS.get('admin:meta:' + id));
  await eq(meta.adminNote, '第一条备注\n第二条备注', '备注默认追加保留旧备注');
  const replaced = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', headers: H, body: { note: '覆盖后的备注', mode: 'replace' },
  });
  await eq(replaced.status, 200, '备注覆盖模式应 200');
  await eq(JSON.parse(await env.LETTERS.get('admin:meta:' + id)).adminNote, '覆盖后的备注', 'mode=replace 覆盖旧备注');
  const badMode = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', headers: H, body: { note: 'x', mode: 'other' },
  });
  await eq(badMode.status, 400, '非法备注模式应 400');
  await eq((await badMode.json()).error, 'bad_mode', '非法备注模式错误码');
  await eq((await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', headers: H, body: { note: '   ' },
  })).status, 400, '空追加备注应 400');

  const big = '旧'.repeat(600);
  await call(env, '/admin/api/letters/' + id + '/note', { method: 'POST', headers: H, body: { note: big, mode: 'replace' } });
  const tooLong = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', headers: H, body: { note: '新'.repeat(450) },
  });
  await eq(tooLong.status, 400, '单条备注追加合并超长应 400');
  await eq((await tooLong.json()).error, 'note_too_long', '单条备注超长错误码 note_too_long');
  await eq(JSON.parse(await env.LETTERS.get('admin:meta:' + id)).adminNote, big, '单条备注合并超长不裁切旧备注');
  const cleared = await call(env, '/admin/api/letters/' + id + '/note', {
    method: 'POST', headers: H, body: { note: '', mode: 'replace' },
  });
  await eq(cleared.status, 200, '覆盖模式允许清空备注');
  await eq(JSON.parse(await env.LETTERS.get('admin:meta:' + id)).adminNote, '', '清空备注后为空');

  // 审核状态筛选与统计
  await call(env, '/admin/api/letters/' + id + '/review', { method: 'POST', headers: H, body: { reviewed: true } });
  const un = await (await call(env, '/admin/api/letters?reviewed=0', { headers: H })).json();
  ok(un.items.length === 1 && un.items[0].id === encId, '按审核状态筛选未审核（含加密信）');
  const rv = await (await call(env, '/admin/api/letters?reviewed=1', { headers: H })).json();
  ok(rv.items.length === 1 && rv.items[0].id === id, '按审核状态筛选已审核');
  const combo = await (await call(env, '/admin/api/letters?encrypted=1&reviewed=0', { headers: H })).json();
  ok(combo.items.length === 1 && combo.items[0].id === encId, '加密 + 未审核筛选加密审核队列');
  const now = Math.floor(Date.now() / 1000);
  const since = await (await call(env, '/admin/api/letters?reviewedSince=' + (now - 60), { headers: H })).json();
  ok(since.items.length === 1 && since.items[0].id === id, '按审核时间起筛选');
  const future = await (await call(env, '/admin/api/letters?reviewedSince=' + (now + 60), { headers: H })).json();
  await eq(future.items.length, 0, '审核时间筛选未来为空');
  const stats = await (await call(env, '/admin/api/stats', { headers: H })).json();
  await eq(stats.reviewed, 1, '统计已审核数');
  await eq(stats.unreviewed, 1, '统计未审核数');
  await eq(stats.encryptedUnreviewed, 1, '统计加密待审核数');

  // 旧索引 metadata 没有 rv 时，审核筛选回退读后台记录
  for (const k of env.LETTERS.map.keys()) {
    if (k.startsWith('admin:idx:') && k.endsWith(':' + id)) {
      const e = env.LETTERS.map.get(k);
      if (e.metadata) delete e.metadata.rv;
    }
  }
  const legacyRv = await (await call(env, '/admin/api/letters?reviewed=1', { headers: H })).json();
  ok(legacyRv.items.some(x => x.id === id), '旧索引缺 rv 时审核筛选回退后台记录');
}

async function testPreviewPrivacyAndOpenLimit() {
  const env = await adminEnv();
  const past = Math.floor(Date.now() / 1000) - 10;

  // 撤回：短链预览不再带署名/摘要，预览摘要键被删除
  const a = await create(env, { to: '小满', from: '阿树', m: '只属于两个人的秘密' });
  const html1 = await (await call(env, '/s/' + a.data.id)).text();
  ok(html1.includes('阿树写给你的信') && html1.includes('只属于两个人的秘密'), '撤回前预览带署名与摘要');
  await call(env, '/api/letters/' + a.data.id + '/revoke', { method: 'POST', body: { key: a.data.key } });
  const html2 = await (await call(env, '/s/' + a.data.id)).text();
  ok(!html2.includes('阿树写给你的信') && !html2.includes('只属于两个人的秘密'), '撤回后短链预览不再泄露署名与摘要');
  ok(html2.includes('这封信现在打不开了'), '撤回后预览改为中性提示');
  ok(!(await env.LETTERS.get('meta:' + a.data.id)), '撤回后删除预览摘要 meta');
  await eq((await call(env, '/api/letters/' + a.data.id)).status, 410, '撤回后接口仍 410');

  // 管理员撤回同样删除摘要
  const b = await create(env, { to: '甲', from: '乙', m: '管理员撤回测试正文' });
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);
  await call(env, '/admin/api/letters/' + b.data.id + '/revoke', { method: 'POST', body: {}, headers: H });
  const bHtml = await (await call(env, '/s/' + b.data.id)).text();
  ok(!bHtml.includes('乙写给你的信') && !bHtml.includes('管理员撤回测试正文'), '管理员撤回后预览不泄露');
  ok(!(await env.LETTERS.get('meta:' + b.data.id)), '管理员撤回后删除预览摘要');

  // 过期：预览中性
  const c = await create(env, { to: '丙', from: '丁', m: '过期信的秘密正文' });
  const cMeta = JSON.parse(await env.LETTERS.get('meta:' + c.data.id));
  await env.LETTERS.put('meta:' + c.data.id, JSON.stringify({ ...cMeta, e: past }));
  const cGot = await env.LETTERS.getWithMetadata('letter:' + c.data.id);
  await env.LETTERS.put('letter:' + c.data.id, cGot.value, { metadata: { ...cGot.metadata, e: past } });
  const cHtml = await (await call(env, '/s/' + c.data.id)).text();
  ok(!cHtml.includes('丁写给你的信') && !cHtml.includes('过期信的秘密正文'), '过期后预览不泄露');
  await eq((await call(env, '/api/letters/' + c.data.id)).status, 410, '过期信接口 410');

  // 次数用完：预览中性
  const d = await create(env, { to: '戊', from: '己', m: '只看一次的秘密' }, { maxViews: 1 });
  await call(env, '/api/letters/' + d.data.id);
  const dHtml = await (await call(env, '/s/' + d.data.id)).text();
  ok(!dHtml.includes('己写给你的信') && !dHtml.includes('只看一次的秘密'), '次数用完预览不泄露');

  // 页面方法限制
  await eq((await call(env, '/s/' + d.data.id, { method: 'POST', body: {} })).status, 405, '/s 只允许 GET/HEAD');
  await eq((await call(env, '/m/' + d.data.id, { method: 'POST', body: {} })).status, 405, '/m 只允许 GET/HEAD');
  const mpRes = await call(env, '/m/' + d.data.id);
  await eq(mpRes.status, 200, '/m GET 正常');
  const mp = await mpRes.text();
  ok(mp.includes('<button id="revoke" disabled>'), '管理页撤回按钮初始禁用');
  ok(mp.includes('/js/manage.js?v='), '管理页脚本带版本号');

  // 打开上报限流：同一 IP 每分钟最多 30 次
  const env2 = makeEnv({ RATE_LIMIT: '500' });
  const e = await create(env2);
  let last = null;
  for (let i = 0; i < 30; i++) last = await call(env2, '/api/letters/' + e.data.id + '/opened', { method: 'POST' });
  await eq(last.status, 200, '每分钟 30 次内打开上报正常');
  const over = await call(env2, '/api/letters/' + e.data.id + '/opened', { method: 'POST' });
  await eq(over.status, 429, '第 31 次打开上报应 429');
  await eq((await over.json()).error, 'rate_limited', '打开上报限流错误码');
  ok(Number(over.headers.get('retry-after')) >= 1, '打开上报限流带 retry-after');

  // 请求体声明过大直接 413，不解析 JSON
  const huge = await worker.fetch(new Request(BASE + '/api/letters', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '999999' },
    body: JSON.stringify({ payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' }),
  }), env2, ctx);
  await eq(huge.status, 413, '声明请求体过大直接 413');
  await eq((await huge.json()).error, 'too_large', '请求体过大错误码');

  // 读取接口带完整安全头
  const rd = await call(env2, '/api/letters/' + e.data.id);
  await eq(rd.headers.get('cross-origin-opener-policy'), 'same-origin', '读取接口带 COOP');
  await eq(rd.headers.get('x-frame-options'), 'SAMEORIGIN', '读取接口带 XFO');
  await eq(rd.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', '读取接口带 HSTS');
  ok((rd.headers.get('permissions-policy') || '').includes('camera=()'), '读取接口带 permissions-policy');

  // 创建限流 429 带 retry-after
  const env3 = makeEnv({ RATE_LIMIT: '1' });
  await create(env3);
  const limited = await create(env3);
  await eq(limited.res.status, 429, '限流创建 429');
  ok(Number(limited.res.headers.get('retry-after')) >= 1, '创建限流带 retry-after');

  // 统计里的已过期数（撤回的信不重复计入过期）
  const env4 = await adminEnv();
  const f = await create(env4);
  const idxKey = [...env4.LETTERS.map.keys()].find(k => k.startsWith('admin:idx:') && k.endsWith(':' + f.data.id));
  const entry = env4.LETTERS.map.get(idxKey);
  await env4.LETTERS.put(idxKey, '', { metadata: { ...entry.metadata, e: past } });
  const fGot = await env4.LETTERS.getWithMetadata('letter:' + f.data.id);
  await env4.LETTERS.put('letter:' + f.data.id, fGot.value, { metadata: { ...fGot.metadata, e: past } });
  const g = await create(env4);
  await call(env4, '/admin/api/letters/' + g.data.id + '/revoke', { method: 'POST', body: {}, headers: adminHeaders((await loginAdmin(env4)).cookie) });
  const stats = await (await call(env4, '/admin/api/stats', { headers: adminHeaders((await loginAdmin(env4)).cookie) })).json();
  await eq(stats.expired, 1, '统计已过期数');
  await eq(stats.revoked, 1, '统计撤回数不重复计入过期');
}

async function testRound2Hardening() {
  const env = await adminEnv();

  // 公开接口的方法限制：路径存在但方法不对时返回 405 + Allow，而不是含糊的 404
  const getList = await call(env, '/api/letters');
  await eq(getList.status, 405, 'GET /api/letters 应 405');
  await eq((await getList.json()).error, 'method_not_allowed', 'GET /api/letters 错误码');
  await eq(getList.headers.get('allow'), 'POST', '405 响应带 Allow');

  const { data: letter } = await create(env);
  const id = letter.id;
  await eq((await call(env, '/api/letters/' + id, { method: 'POST', body: {} })).status, 405, 'POST 读取接口应 405');
  await eq((await call(env, '/api/letters/' + id + '/opened')).status, 405, 'GET 打开上报应 405');
  await eq((await call(env, '/api/letters/' + id + '/revoke')).status, 405, 'GET 撤回应 405');
  await eq((await call(env, '/api/letters/' + id + '/manage')).status, 405, 'GET 管理接口应 405');

  // 没有 Content-Length 的超大请求体：流式读取超限即拒绝，不整个读进内存
  const bigBody = JSON.stringify({
    payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', pad: 'x'.repeat(500000),
  });
  const bigReq = new Request(BASE + '/api/letters', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: bigBody,
  });
  await eq(bigReq.headers.get('content-length'), null, '测试请求不带 Content-Length');
  const bigRes = await worker.fetch(bigReq, env, ctx);
  await eq(bigRes.status, 413, '无 Content-Length 的超大请求体应 413');
  await eq((await bigRes.json()).error, 'too_large', '超大请求体错误码');
  // 接近上限的正常请求仍然可以通过
  const okBig = await call(env, '/api/letters', {
    method: 'POST',
    body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', pad: 'x'.repeat(200000) },
  });
  await eq(okBig.status, 200, '未超上限的请求仍可正常创建');

  // 状态筛选与列表状态一致：次数用完的信属于 limit，不再混进 normal
  const env2 = await adminEnv();
  const { cookie } = await loginAdmin(env2);
  const H = adminHeaders(cookie);
  const once = await create(env2, {}, { maxViews: 1 });
  await call(env2, '/api/letters/' + once.data.id);
  const normal = await (await call(env2, '/admin/api/letters?status=normal', { headers: H })).json();
  ok(!normal.items.some(x => x.id === once.data.id), '次数用完的信不出现在 status=normal');
  const limited = await (await call(env2, '/admin/api/letters?status=limit', { headers: H })).json();
  ok(limited.items.some(x => x.id === once.data.id && x.status === 'limit'), '次数用完的信出现在 status=limit');

  // 导出并发读取后结果与筛选条件保持一致
  const exp = await (await call(env2, '/admin/api/export?format=json&status=limit', { headers: H })).json();
  ok(exp.items.some(x => x.id === once.data.id), '按状态导出包含次数用完的信');
  ok(exp.items.every(x => x.status === 'limit'), '按状态导出只含 limit');

  // 登录失败限流：响应体带 retryAfter，登录页的错误区带 role=alert 并会提示等待秒数
  const env3 = await adminEnv();
  const ip = { 'cf-connecting-ip': '198.51.100.7' };
  for (let i = 0; i < 5; i++) await loginAdmin(env3, 'bad-' + i, ip);
  const blocked = await loginAdmin(env3, 'bad-again', ip);
  await eq(blocked.res.status, 429, '连续错 5 次登录应 429');
  ok(Number(blocked.data.retryAfter) >= 1, '登录限流返回 retryAfter');
  ok(Number(blocked.res.headers.get('retry-after')) >= 1, '登录限流返回 Retry-After 头');
  const lp = await (await call(env3, '/admin')).text();
  ok(lp.includes('role="alert"'), '登录页错误提示带 role=alert');
  ok(lp.includes('retryAfter'), '登录页提示等待秒数');
}

async function testRound3Polish() {
  const env = await adminEnv();

  // 照片格式只接受 PNG / JPEG / WebP，GIF / BMP / AVIF 在入库前就拒绝
  for (const mime of ['gif', 'bmp', 'avif']) {
    const p = 'data:image/' + mime + ';base64,' + PHOTO120.split(',')[1];
    const bad = await call(env, '/api/letters', {
      method: 'POST', body: { payload: letterPayload({ p }), enc: 0, expires: '30d', theme: 'leaves' },
    });
    await eq(bad.status, 400, `照片格式 ${mime} 应被拒绝`);
    await eq((await bad.json()).error, 'bad_payload', `照片格式 ${mime} 错误码`);
  }

  // 加密载荷白名单：信封里夹带的明文/未知字段、请求外层的额外字段，都不会落库
  const encRes = await call(env, '/api/letters', {
    method: 'POST',
    body: {
      payload: sealedEnvelope({ to: '注入', m: '注入正文', extra: 1 }),
      enc: 1, expires: '7d', theme: 'wave', to: '外层注入',
    },
  });
  await eq(encRes.status, 200, '带额外字段的加密信封仍可创建');
  const eid = (await encRes.json()).id;
  const storedEnc = JSON.parse(gunzipSync(Buffer.from(new Uint8Array(env.LETTERS.map.get('letter:' + eid).value))).toString('utf8'));
  await eq(Object.keys(storedEnc).sort().join(','), 'd,enc,i,s,v', '加密载荷只保存白名单字段');
  ok(!('to' in storedEnc) && !('m' in storedEnc) && !('extra' in storedEnc), '加密载荷不保存额外或明文字段');
  const encBrief = JSON.parse(await env.LETTERS.get('meta:' + eid));
  ok(encBrief.x === 1 && !('to' in encBrief) && !('f' in encBrief) && !('s' in encBrief), '加密信摘要不含明文姓名/正文');

  // 名称规范化：服务端 trim 并折叠连续空白，与前端同一口径
  const envN = await adminEnv();
  const { cookie: nc } = await loginAdmin(envN);
  const NH = adminHeaders(nc);
  const named = await create(envN, { to: '  小   满  ', from: ' 阿  树 ', m: '你好' });
  await eq(named.res.status, 200, '带多余空白的姓名应通过');
  const nid = named.data.id;
  const brief = JSON.parse(await envN.LETTERS.get('meta:' + nid));
  await eq(brief.to, '小 满', '摘要里的收件人空白折叠');
  await eq(brief.f, '阿 树', '摘要里的署名空白折叠');
  const storedNamed = JSON.parse(gunzipSync(Buffer.from(new Uint8Array(envN.LETTERS.map.get('letter:' + nid).value))).toString('utf8'));
  await eq(storedNamed.to, '小 满', '存储载荷里的收件人空白折叠');
  await eq(storedNamed.from, '阿 树', '存储载荷里的署名空白折叠');
  const nd = await (await call(envN, '/admin/api/letters/' + nid, { headers: NH })).json();
  await eq(nd.to, '小 满', '后台详情里的收件人已规范化');
  await eq(nd.from, '阿 树', '后台详情里的署名已规范化');

  // 统计口径：接口显式标记打开次数为近似值，后台页面与管理页均有说明
  const st = await (await call(envN, '/admin/api/stats', { headers: NH })).json();
  await eq(st.viewsApproximate, true, '统计接口标记 viewsApproximate=true');
  const adminHtml = await (await call(envN, '/admin', { headers: NH })).text();
  ok(adminHtml.includes('不作为精确审计依据'), '后台页面说明打开次数不作为精确审计依据');
  ok(adminHtml.includes('<th>查看次数</th>') && adminHtml.includes("kv('查看次数'"), '后台表头与详情使用查看次数字段');
  const manageHtml = await (await call(envN, '/m/' + nid)).text();
  ok(manageHtml.includes('以服务端原子计数为准'), '管理页标注打开次数以原子计数为准');

  // 同一 isolate 内并发上报：只看一次的信只能成功一次，不会一起放行
  const envO = await adminEnv();
  const once = await create(envO, {}, { maxViews: 1 });
  const oid = once.data.id;
  const burst = await Promise.all([1, 2, 3].map(() => call(envO, '/api/letters/' + oid)));
  const codes = burst.map(r => r.status).sort((a, b) => a - b);
  ok(codes.filter(x => x === 200).length === 1 && codes.filter(x => x === 410).length === 2,
    '并发交付不突破只看一次', JSON.stringify(codes));
  await eq(Number(await envO.LETTERS.get('views:' + oid)) || 0, 1, '并发交付后打开次数仍为 1');

  // 稀疏筛选 + 分页：匹配项排在 60 条索引的后段，扫描上限足够时一页能捞到
  const envP = await adminEnv();
  for (let i = 0; i < 60; i++) {
    await create(envP, { to: '分页' + i, from: '测试', m: '第 ' + i + ' 封' }, { theme: 'leaves' });
  }
  const { cookie: pc } = await loginAdmin(envP);
  const PH = adminHeaders(pc);
  const idxKeys = [...envP.LETTERS.map.keys()].filter(k => k.startsWith('admin:idx:')).sort();
  const lateKey = idxKeys[58];
  const lateId = lateKey.split(':').pop();
  const lateEntry = envP.LETTERS.map.get(lateKey);
  await envP.LETTERS.put(lateKey, '', { metadata: { ...lateEntry.metadata, t: 'maple' } });
  const lateRec = JSON.parse(await envP.LETTERS.get('admin:meta:' + lateId));
  await envP.LETTERS.put('admin:meta:' + lateId, JSON.stringify({ ...lateRec, theme: 'maple' }));
  const sparse = await (await call(envP, '/admin/api/letters?theme=maple&limit=5', { headers: PH })).json();
  ok(sparse.items.length === 1 && sparse.items[0].id === lateId, '稀疏筛选能扫过 10 段以上索引找到记录');
  ok(sparse.scannedPages >= 11, '稀疏筛选确实扫描了超过 10 段索引', String(sparse.scannedPages));

  // 筛选后的游标分页不重不漏
  const envQ = await adminEnv();
  for (let i = 0; i < 24; i++) {
    await create(envQ, { to: '筛选' + i, from: '测试', m: '内容' + i }, { theme: 'leaves' });
  }
  const { cookie: qc } = await loginAdmin(envQ);
  const QH = adminHeaders(qc);
  const qKeys = [...envQ.LETTERS.map.keys()].filter(k => k.startsWith('admin:idx:')).sort();
  const want = [];
  for (const pos of [1, 7, 13, 23]) {
    const k = qKeys[pos];
    const id = k.split(':').pop();
    want.push(id);
    const ent = envQ.LETTERS.map.get(k);
    await envQ.LETTERS.put(k, '', { metadata: { ...ent.metadata, t: 'wave' } });
    const rec = JSON.parse(await envQ.LETTERS.get('admin:meta:' + id));
    await envQ.LETTERS.put('admin:meta:' + id, JSON.stringify({ ...rec, theme: 'wave' }));
  }
  const got = [];
  let cur = null, guard = 0;
  do {
    const p = await (await call(envQ, '/admin/api/letters?theme=wave&limit=2' + (cur ? '&cursor=' + encodeURIComponent(cur) : ''), { headers: QH })).json();
    for (const it of p.items) got.push(it.id);
    cur = p.nextCursor;
    guard++;
  } while (cur && guard < 20);
  await eq(got.length, want.length, '筛选分页遍历数量与目标一致');
  await eq(new Set(got).size, want.length, '筛选分页无重复');
  ok(want.every(id => got.includes(id)), '筛选分页未漏掉任何匹配记录');

  // 后台撤回流程：列表状态、公开读取与审计同步
  const envR = await adminEnv();
  const rl = await create(envR, { to: '撤回', from: '管理员', m: '请撤回这封' });
  const { cookie: rc } = await loginAdmin(envR);
  const RH = adminHeaders(rc);
  const revoked = await call(envR, '/admin/api/letters/' + rl.data.id + '/revoke', { method: 'POST', body: {}, headers: RH });
  await eq(revoked.status, 200, '后台撤回接口成功');
  const pub = await call(envR, '/api/letters/' + rl.data.id);
  await eq(pub.status, 410, '后台撤回后公开读取 410');
  await eq((await pub.json()).error, 'revoked', '后台撤回后错误码 revoked');
  const listR = await (await call(envR, '/admin/api/letters?status=revoked', { headers: RH })).json();
  ok(listR.items.some(x => x.id === rl.data.id && x.revoked), '后台撤回后列表状态为 revoked');
  const auditR = await (await call(envR, '/admin/api/audit?letterId=' + rl.data.id, { headers: RH })).json();
  ok(auditR.items.some(x => x.action === 'letter_revoked_by_admin'), '后台撤回写入审计');
}

async function testRound4Turnstile() {
  const calls = [];
  let nextVerify = { status: 200, body: { success: true, action: 'create_letter' } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://challenges.cloudflare.com/turnstile/v0/siteverify')) {
      const form = init && init.body;
      calls.push({
        method: init && init.method,
        secret: form && typeof form.get === 'function' ? form.get('secret') : null,
        response: form && typeof form.get === 'function' ? form.get('response') : null,
        remoteip: form && typeof form.get === 'function' ? form.get('remoteip') : null,
      });
      if (nextVerify.throw) throw new Error('network down');
      return new Response(JSON.stringify(nextVerify.body), {
        status: nextVerify.status || 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try {
    // 未配置时不启用：配置接口返回 null，创建无需 token
    const envOff = makeEnv();
    const offCfg = await (await call(envOff, '/api/config')).json();
    await eq(offCfg.turnstile, null, '未配置 Turnstile 时 /api/config 返回 null');
    await eq((await create(envOff)).res.status, 200, '未配置 Turnstile 时创建直接通过');
    await eq(calls.length, 0, '未配置 Turnstile 时不请求 siteverify');

    // 配置后：/api/config 只暴露 siteKey；站点 key/secret 必须成对才启用
    const env = makeEnv({ TURNSTILE_SITE_KEY: 'site-key-test', TURNSTILE_SECRET: 'secret-test', RATE_LIMIT: '1' });
    const cfgRes = await call(env, '/api/config');
    await eq(cfgRes.status, 200, '/api/config 应 200');
    const cfg = await cfgRes.json();
    await eq(cfg.turnstile && cfg.turnstile.siteKey, 'site-key-test', '/api/config 返回 siteKey');
    ok(!('secret' in (cfg.turnstile || {})), '/api/config 不泄露 secret');
    const postCfg = await call(env, '/api/config', { method: 'POST' });
    await eq(postCfg.status, 405, 'POST /api/config 应 405');
    await eq(postCfg.headers.get('allow'), 'GET, HEAD', '/api/config 允许方法头');
    const onlyKey = makeEnv({ TURNSTILE_SITE_KEY: 'site-key-test' });
    await eq((await (await call(onlyKey, '/api/config')).json()).turnstile, null, '只有 siteKey 没有 secret 时不启用');
    await eq((await create(onlyKey)).res.status, 200, '只有 siteKey 时创建跳过验证');

    // 缺 token → 403 turnstile_required，不调用 siteverify、不消耗创建额度
    const missing = await call(env, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
    });
    await eq(missing.status, 403, '缺 Turnstile token 应 403');
    await eq((await missing.json()).error, 'turnstile_required', '缺 token 错误码');
    await eq(calls.length, 0, '缺 token 不调用 siteverify');

    // 验证失败的 token → 403 turnstile_failed；失败不占用限流额度
    nextVerify = { status: 200, body: { success: false, 'error-codes': ['invalid-input-response'] } };
    const failed = await call(env, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'bad-token' },
    });
    await eq(failed.status, 403, '验证失败的 token 应 403');
    await eq((await failed.json()).error, 'turnstile_failed', '验证失败错误码');
    await eq(calls.length, 1, '失败时调用一次 siteverify');
    await eq(calls[0].secret, 'secret-test', 'siteverify 携带 secret');
    await eq(calls[0].response, 'bad-token', 'siteverify 携带 response');
    ok(calls[0].remoteip == null, 'local 环境不带 remoteip');

    // 两次失败后（limit=1）仍能创建成功：验证失败没有消耗创建额度
    nextVerify = { status: 200, body: { success: true, action: 'create_letter' } };
    const valid = await call(env, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'good-token' },
    });
    await eq(valid.status, 200, '有效 token 应创建成功');
    ok(!!(await valid.clone().json()).id, '有效 token 返回信件 id');
    await eq(calls.length, 2, '有效 token 再调用一次 siteverify');
    await eq(calls[1].response, 'good-token', '第二次校验携带新 token');

    // 请求头回退（cf-turnstile-response）并携带真实 IP；action 不匹配要拒绝；上游异常 503
    const env2 = makeEnv({ TURNSTILE_SITE_KEY: 'site-key-test', TURNSTILE_SECRET: 'secret-test', RATE_LIMIT: '500' });
    const viaHeader = await call(env2, '/api/letters', {
      method: 'POST',
      headers: { 'cf-turnstile-response': 'hdr-token', 'cf-connecting-ip': '203.0.113.9' },
      body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
    });
    await eq(viaHeader.status, 200, 'cf-turnstile-response 请求头中的 token 也可通过');
    const last = calls[calls.length - 1];
    await eq(last.response, 'hdr-token', '请求头 token 传给 siteverify');
    await eq(last.remoteip, '203.0.113.9', '非 local 环境携带 remoteip');

    nextVerify = { status: 200, body: { success: true, action: 'other_action' } };
    const wrongAction = await call(env2, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'tok' },
    });
    await eq(wrongAction.status, 403, 'action 不匹配应 403');
    await eq((await wrongAction.json()).error, 'turnstile_failed', 'action 不匹配错误码');

    nextVerify = { status: 502, body: { success: false } };
    const upstream5xx = await call(env2, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'tok' },
    });
    await eq(upstream5xx.status, 503, 'siteverify 上游错误应 503');
    await eq((await upstream5xx.json()).error, 'turnstile_unavailable', '上游错误码');
    await eq(upstream5xx.headers.get('retry-after'), '5', '上游错误带 retry-after');

    nextVerify = { throw: true };
    const networkErr = await call(env2, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'tok' },
    });
    await eq(networkErr.status, 503, 'siteverify 网络异常应 503');
    await eq((await networkErr.json()).error, 'turnstile_unavailable', '网络异常错误码');

    // 加密信同样需要验证
    nextVerify = { status: 200, body: { success: true, action: 'create_letter' } };
    const encNoToken = await call(env2, '/api/letters', {
      method: 'POST', body: { payload: sealedEnvelope(), enc: 1, expires: '7d', theme: 'wave' },
    });
    await eq(encNoToken.status, 403, '加密信缺 token 同样 403');
    await eq((await encNoToken.json()).error, 'turnstile_required', '加密信缺 token 错误码');
    const encOk = await call(env2, '/api/letters', {
      method: 'POST', body: { payload: sealedEnvelope(), enc: 1, expires: '7d', theme: 'wave', turnstileToken: 'enc-token' },
    });
    await eq(encOk.status, 200, '加密信带有效 token 应通过');

    // 前端与页面接线：配置预取、验证弹层、CSP 放行 Turnstile
    const appSrc = readFrontSrc();
    const homeHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    ok(appSrc.includes('https://challenges.cloudflare.com/turnstile/v0/api.js'), '前端缺少 Turnstile 脚本地址');
    ok(appSrc.includes("fetchWithTimeout('/api/config'") && appSrc.includes('openVerify(') && appSrc.includes('turnstileToken'), '前端缺少配置预取或验证流程');
    ok(homeHtml.includes('id="verifyPanel" role="dialog" aria-modal="true"'), '首页缺少人机验证弹层语义');
    ok(homeHtml.includes('是你本人在寄信'), '首页缺少人机验证标题文案');
    const home = await call(env2, '/');
    const csp = home.headers.get('content-security-policy') || '';
    ok(csp.includes('https://challenges.cloudflare.com'), 'CSP 未放行 Cloudflare Turnstile');
  } finally {
    // eslint-disable-next-line require-atomic-updates -- 测试结束恢复原始 fetch
    globalThis.fetch = realFetch;
  }
}

async function testRound5IndexAndSemantics() {
  const env = await adminEnv();
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);
  const one = await create(env, { to: '索引', from: '测试', m: '看看 metadata 同步。' }, { maxViews: 1 });
  const id = one.data.id;
  const opened = await call(env, '/api/letters/' + id);
  await eq(opened.status, 200, '限次信交付成功并计数');

  // 打开次数与最近访问时间同步进索引 metadata
  const idxKey = [...env.LETTERS.map.keys()].find(k => k.startsWith('admin:idx:') && k.endsWith(':' + id));
  ok(!!idxKey, '能找到 admin:idx 索引 key');
  const ent = env.LETTERS.map.get(idxKey);
  await eq(ent.metadata.v, 1, '索引 metadata 同步打开次数 v=1');
  ok(ent.metadata.a > 0, '索引 metadata 同步最近访问时间 a');

  // 删除 views 键后仍能按 metadata 识别“次数用完”，证明筛选不再逐封读 views
  await env.LETTERS.delete('views:' + id);
  const lim = await (await call(env, '/admin/api/letters?status=limit', { headers: H })).json();
  ok(lim.items.some(x => x.id === id), '缺 views 键时 status=limit 仍由索引 metadata 命中');
  const norm = await (await call(env, '/admin/api/letters?status=normal', { headers: H })).json();
  ok(!norm.items.some(x => x.id === id), '次数用完的信不出现在 status=normal');

  // 过期残片：把索引里的过期时间推到 30 天保留窗口之前，统计应计入 purgeable
  const nowSec = Math.floor(Date.now() / 1000);
  await env.LETTERS.put(idxKey, ent.value, { metadata: { ...ent.metadata, e: nowSec - 40 * 86400 } });
  const st = await (await call(env, '/admin/api/stats', { headers: H })).json();
  ok(st.purgeable >= 1, '统计返回过期残片数 purgeable', String(st.purgeable));
  await eq(st.viewsApproximate, true, '统计仍标记打开次数为近似值');

  // 后台页面的批量跳过汇总、过期残片与加密复核提示
  const page = await (await call(env, '/admin', { headers: H })).text();
  ok(page.includes('过期残片') && page.includes('跳过（未找到）') && page.includes('人工审核：不可'), '后台页面缺少新增提示或统计');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const appSrc = readFrontSrc();

  // 首页语义：mobile-web-app-capable、按钮显式 type、分享与密码锁表单
  ok(html.includes('<meta name="mobile-web-app-capable" content="yes" />'), '首页缺少 mobile-web-app-capable');
  const btns = html.match(/<button\b[^>]*>/g) || [];
  ok(btns.length > 0 && btns.every(t => /\btype=/.test(t)), '首页按钮都应显式声明 type');
  ok(html.includes('<form class="share-opts" id="shareOpts" novalidate>') && html.includes('<form class="lock" id="lockPanel"'), '首页应把分享选项与密码锁改成表单');
  ok(appSrc.includes("shareOpts.addEventListener('submit'") && appSrc.includes("lockPanel.addEventListener('submit'"), '前端缺少表单提交处理');
}

async function testRound7CountersDraftPwa() {
  // 1) 配置 Durable Object 时，创建限流并发严格不超限
  const fakeC = new FakeCounters();
  const envC = makeEnv({ RATE_LIMIT: '2', COUNTERS: fakeC });
  const creates = await Promise.all([1, 2, 3].map(() => call(envC, '/api/letters', {
    method: 'POST',
    body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
  })));
  const cStatus = creates.map(r => r.status).sort();
  ok(cStatus.filter(x => x === 200).length === 2 && cStatus.filter(x => x === 429).length === 1,
    'DO 并发创建严格不超过每小时上限', JSON.stringify(cStatus));
  const limitedRes = creates.find(r => r.status === 429);
  ok(Number(limitedRes.headers.get('retry-after')) >= 1, 'DO 创建限流带 retry-after');

  // Turnstile 验证失败不消耗 DO 创建额度
  const envT = makeEnv({ RATE_LIMIT: '1', TURNSTILE_SITE_KEY: 'k-test', TURNSTILE_SECRET: 's-test', COUNTERS: new FakeCounters() });
  let tsOk = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('/siteverify')) {
      return new Response(JSON.stringify(tsOk ? { success: true, action: 'create_letter' } : { success: false }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('unexpected fetch');
  };
  try {
    const badTs = await call(envT, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'bad' },
    });
    await eq(badTs.status, 403, 'DO 环境 Turnstile 验证失败 403');
    tsOk = true;
    const goodTs = await call(envT, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'good' },
    });
    await eq(goodTs.status, 200, 'Turnstile 失败不消耗 DO 创建额度');
    const overTs = await call(envT, '/api/letters', {
      method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'good' },
    });
    await eq(overTs.status, 429, 'DO 创建额度用尽后应 429');
  } finally {
    // eslint-disable-next-line require-atomic-updates -- 测试结束恢复原始 fetch
    globalThis.fetch = realFetch;
  }

  // 2) 打开次数：并发打开“只看一次”严格只成功一次
  const fakeO = new FakeCounters();
  const envO = makeEnv({ RATE_LIMIT: '500', COUNTERS: fakeO });
  const once = await create(envO, { m: '原子计数只看一次。' }, { maxViews: 1 });
  const oid = once.data.id;
  const opened = await Promise.all([1, 2, 3].map(() => call(envO, '/api/letters/' + oid)));
  const oStatus = opened.map(r => r.status).sort();
  ok(oStatus.filter(x => x === 200).length === 1 && oStatus.filter(x => x === 410).length === 2,
    'DO 并发交付严格只有一次成功', JSON.stringify(oStatus));
  const win = opened.find(r => r.status === 200);
  await eq(JSON.parse(decodeURIComponent(win.headers.get('x-letter-meta'))).v, 1, 'DO 返回原子计数 1');
  await eq(Number(await envO.LETTERS.get('views:' + oid)) || 0, 1, 'DO 计数镜像写回 KV');
  await eq(fakeO.stores.get('view:' + oid).get('views').v, 1, 'DO 内部状态为 1');
  const afterLimit = await call(envO, '/api/letters/' + oid);
  await eq(afterLimit.status, 410, 'DO 计数满后 GET 返回 410');
  const manage = await call(envO, '/api/letters/' + oid + '/manage', { method: 'POST', body: { key: once.data.key } });
  await eq((await manage.json()).views, 1, '管理接口读取 DO 原子次数');

  // 旧信已有 KV 次数时，DO 以较大值为基数继续严格递增
  const legacy = await create(envO, { m: '旧次数迁移。' }, { maxViews: 3 });
  const lid = legacy.data.id;
  await envO.LETTERS.put('views:' + lid, '2');
  const third = await call(envO, '/api/letters/' + lid);
  await eq(third.status, 200, '旧次数基数下第三次打开成功');
  await eq(JSON.parse(decodeURIComponent(third.headers.get('x-letter-meta'))).v, 3, 'DO 继承旧 KV 次数后递增到 3');
  const fourth = await call(envO, '/api/letters/' + lid);
  await eq(fourth.status, 410, '旧次数基数达到上限后 GET 410');

  // 统计口径：配置 DO 时不再标记近似值
  const adminDo = await adminEnv({ COUNTERS: fakeO });
  const { cookie } = await loginAdmin(adminDo);
  const stats = await (await call(adminDo, '/admin/api/stats', { headers: adminHeaders(cookie) })).json();
  await eq(stats.viewsApproximate, false, '配置 DO 时统计标记 viewsApproximate=false');
  await eq(stats.counters, true, '统计标记 counters=true');

  // 3) 照片结构收紧：IDAT 被篡改、WebP RIFF 长度不符都要拒绝
  const tamperedPng = (() => {
    const [head, b64] = PHOTO120.split(',');
    const buf = Buffer.from(b64, 'base64');
    const i = buf.indexOf(Buffer.from('IDAT'));
    buf[i + 8] ^= 0x5a;
    return head + ',' + buf.toString('base64');
  })();
  const badPngRes = await create(envO, { p: tamperedPng });
  await eq(badPngRes.res.status, 400, 'PNG 校验和被篡改应 400');
  const tamperedWebp = (() => {
    const [head, b64] = PHOTO_WEBP.split(',');
    const buf = Buffer.from(b64, 'base64');
    buf[4] = (buf[4] + 20) & 0xff;
    return head + ',' + buf.toString('base64');
  })();
  const badWebpRes = await create(envO, { p: tamperedWebp });
  await eq(badWebpRes.res.status, 400, 'WebP RIFF 长度不符应 400');
  const goodPhoto = await create(envO, { p: PHOTO120 });
  await eq(goodPhoto.res.status, 200, '结构完整的 120×160 PNG 仍通过');

  // 4) robots.txt：静态规则、允许短链抓取预览、禁止后台与管理接口
  const robotsTxt = readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8');
  const envR = makeEnv({
    ASSETS: {
      async fetch(input) {
        const u = new URL(String(input));
        if (u.pathname === '/robots.txt') return new Response(robotsTxt, { status: 200, headers: { 'content-type': 'text/plain' } });
        return new Response(HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
  });
  const rb = await call(envR, '/robots.txt');
  await eq(rb.status, 200, 'GET /robots.txt 应 200');
  ok((rb.headers.get('content-type') || '').startsWith('text/plain'), 'robots.txt 应为 text/plain');
  ok((rb.headers.get('cache-control') || '').includes('max-age=3600'), 'robots.txt 缓存头');
  const rbText = await rb.text();
  ok(rbText.includes('Allow: /s/') && rbText.includes('Disallow: /admin') &&
    rbText.includes('Disallow: /m/') && rbText.includes('Disallow: /api/'), 'robots.txt 规则完整');
  await eq((await call(envR, '/robots.txt', { method: 'POST' })).status, 405, 'POST /robots.txt 应 405');

  // 5) 前端草稿、表单语义与 PWA 快捷方式静态断言
  const appSrc = readFrontSrc();
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const privacy = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  const manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  ok(appSrc.includes("DRAFT_KEY = 'shuxin-draft-v1'") && appSrc.includes('sessionStorage.setItem(DRAFT_KEY') &&
    appSrc.includes('sessionStorage.removeItem(DRAFT_KEY)'), '前端缺少 sessionStorage 草稿读写与清理');
  ok(appSrc.includes('function draftPayload') && appSrc.includes('if (pass)') && appSrc.includes('enc: 1, theme: state.theme'),
    '加密草稿应只保留封面与选项');
  ok(appSrc.includes("window.addEventListener('beforeunload'") && appSrc.includes('function hasUnsavedWork'),
    '缺少未发送内容离开提示');
  ok(html.includes('name="username" autocomplete="username"') && (html.match(/name="username"/g) || []).length >= 2,
    '分享密码与锁信表单应各有一个隐藏用户名字段');
  ok(html.includes('id="preLinkMeta"') && appSrc.includes('estimateFallbackLinkLength') && appSrc.includes('updatePreLinkHint'),
    '缺少长链接降级提前估算提示');
  ok(manifest.shortcuts && manifest.shortcuts.some(x => x.url === '/?write=1'),
    'manifest 缺少“写一封”快捷方式');
  ok(appSrc.includes("history.replaceState") && appSrc.includes("get('write') === '1'"),
    '前端缺少写一封快捷入口处理');
  ok(privacy.includes('sessionStorage') && privacy.includes('Durable Object') && privacy.includes('原子计数'),
    '隐私页需同步本地草稿与原子计数口径');
  // 6) 分享密码区默认收起为右下角极淡小字，点击才展开
  ok(/id="passToggle"[^>]*aria-expanded="false"[^>]*aria-controls="passBox"/.test(html) &&
    /id="passBox"[^>]*hidden[\s\S]*?id="sharePass"/.test(html),
    '分享密码区应默认收起在右下角小字入口后');
  ok(appSrc.includes('function setPassExpanded') && appSrc.includes("passToggle.addEventListener('click'") &&
    appSrc.includes("e.key === 'Escape'") && appSrc.includes('function updatePassTrigger'),
    '缺少分享密码区的点击展开、Esc/点外部收起与「已加密码」状态');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  ok(/\.pass-toggle\{[\s\S]*?font:9\.5px\/1\.4 var\(--serif\)[\s\S]*?color:rgba\(38,40,44,\.26\)/.test(css) &&
    /\.pass-box\{[\s\S]*?width:100%[\s\S]*?background:rgba\(255,255,255,\.58\)/.test(css),
    '分享密码入口应为右下角极淡小字，展开区在面板内展开且不遮挡生成按钮');
}


async function testRound8ConsistencyAndResilience() {
  // 1) Unicode 规范化：NFC、去零宽/双向控制/变体选择符，正文先规范化再计数
  const envU = await adminEnv();
  const uni = await create(envU, {
    to: '小\u200b满',
    from: '阿\u202e树\u200d',
    m: '你\u200b好\ufe0f，e\u0301 世界',
  });
  await eq(uni.res.status, 200, '含零宽/组合字符的信件应可创建');
  const { cookie: uniCookie } = await loginAdmin(envU);
  const uniDetailRes = await call(envU, '/admin/api/letters/' + uni.data.id, { headers: adminHeaders(uniCookie) });
  const uniDetail = await uniDetailRes.json();
  await eq(uniDetail.to, '小满', '收件人应去除零宽字符');
  await eq(uniDetail.from, '阿树', '署名应去除零宽与双向控制符');
  await eq(uniDetail.body, '你好，é 世界', '正文应 NFC 规范化并去除不可见格式字符');
  const uniList = await (await call(envU, '/admin/api/letters?to=' + encodeURIComponent('小\u200b满'), {
    headers: adminHeaders(uniCookie),
  })).json();
  ok((uniList.items || []).some(x => x.id === uni.data.id), '后台筛选也应使用同一份规范化结果');

  // 规范化后再计长度：300 字正文 + 40 个零宽字符仍可保存，但存储后只有 300 字
  const bodyOk = await create(envU, { m: '字'.repeat(300) + '\u200b'.repeat(40) });
  await eq(bodyOk.res.status, 200, '正文应先规范化再按 300 字计长度');
  const bodyStored = await envU.LETTERS.get('letter:' + bodyOk.data.id);
  const bodyObj = JSON.parse(gunzipSync(Buffer.from(new Uint8Array(bodyStored))).toString('utf8'));
  await eq(bodyObj.m.length, 300, '存储的正文应已去除不可见字符');
  const bodyLong = await create(envU, { m: '字'.repeat(301) + '\u200b'.repeat(10) });
  await eq(bodyLong.res.status, 400, '规范化后正文超过 300 字仍应 400');
  // 原始名字超过 64 字符（即使规范化后很短）拒绝，避免不可见字符刷长度
  const rawName = await call(envU, '/api/letters', {
    method: 'POST',
    body: {
      payload: JSON.stringify({ v: 1, t: 'leaves', to: '名'.repeat(4) + '\u200b'.repeat(61), from: '阿树', m: '正文', p: '' }),
      enc: 0, expires: '30d', theme: 'leaves',
    },
  });
  await eq(rawName.status, 400, '原始名字超过 64 字符应 400');
  // 非字符串正文不能被 normalizeBody 转成字符串混过去
  const numBody = await call(envU, '/api/letters', {
    method: 'POST',
    body: {
      payload: JSON.stringify({ v: 1, t: 'leaves', to: '小满', from: '阿树', m: 12345, p: '' }),
      enc: 0, expires: '30d', theme: 'leaves',
    },
  });
  await eq(numBody.status, 400, '非字符串正文应 400');
  // 组合字符名字按 NFC 后计数/存储
  const nfcName = await create(envU, { to: 'e\u0301', from: 'x' });
  await eq(nfcName.res.status, 200, '组合字符名字应可创建');
  const nfcDetail = await (await call(envU, '/admin/api/letters/' + nfcName.data.id, {
    headers: adminHeaders(uniCookie),
  })).json();
  await eq(nfcDetail.to, 'é', '组合字符名字应统一为 NFC');

  // 2) 照片头/结构校验边界披露与静态资源兜底、序号保护
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const appSrc = readFrontSrc();
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const privacy = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  const adminSrc = readFileSync(new URL('./admin-page.js', import.meta.url), 'utf8');
  ok(html.includes('id="manageHint"') && html.includes('丢失后无法重新获取') &&
    appSrc.includes('manageHint.hidden = true') && appSrc.includes('hintEl.hidden = false'),
    '分享成功页应保留管理链接/密钥丢失提示，并在保存失败时显示');
  ok(css.includes('"PingFang SC"') && css.includes('"Microsoft YaHei"') && css.includes('system-ui') &&
    css.includes('sans-serif'), '像素字体应补系统字体兜底');
  ok(appSrc.includes('INVISIBLE_FORMAT_RE') && appSrc.includes('function normalizeBody') &&
    appSrc.includes('letter.value = normalizeBody(data.m)'), '前端缺少与服务端一致的 Unicode 规范化');
  ok(appSrc.includes('let createSeq = 0') && appSrc.includes('let revokeSeq = 0') &&
    appSrc.includes('function cancelCreateFlow') && appSrc.includes('if (stale()) return;') &&
    appSrc.includes('seq !== revokeSeq'), '主站创建/撤回缺少请求序号与旧响应丢弃');
  ok(privacy.includes('照片校验边界') && privacy.includes('不做完整图像解码') &&
    privacy.includes('接口异常计数') && privacy.includes('管理链接和密钥只在生成时出现一次'),
    '隐私页缺少照片校验边界、异常计数或管理链接丢失说明');
  ok(!privacy.includes('密码') && !privacy.includes('密文') && !privacy.includes('加密') && !privacy.includes('解密'),
    '隐私页应删除信件密码/密文相关内容');
  ok(html.includes('class="help-foot"') && !html.includes('加了密码的信件') && !html.includes('只存密文') &&
    !html.includes('密码不会离开你的浏览器'), '帮助弹窗应删除密码/密文说明');
  ok(adminSrc.includes('照片仅按文件头与结构校验') && adminSrc.includes('不做完整图像解码或重采样'),
    '后台详情缺少照片校验边界提示');

  // 3) 异常分类指标：创建失败/限流/Turnstile/照片拒绝/未授权
  const envErr = await adminEnv({ RATE_LIMIT: '1' });
  const badPayload = await call(envErr, '/api/letters', {
    method: 'POST', body: { payload: 'not-json', enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(badPayload.status, 400, '坏 payload 应 400');
  const badPhoto = await create(envErr, { p: PHOTO1 });
  await eq(badPhoto.res.status, 400, '1×1 照片应被拒绝');
  const firstOk = await create(envErr, { m: '第一封。' });
  await eq(firstOk.res.status, 200, '限流 1 的第一封应成功');
  const overLimit = await create(envErr, { m: '第二封。' });
  await eq(overLimit.res.status, 429, '超过每小时限流应 429');
  const unauth = await call(envErr, '/admin/api/stats');
  await eq(unauth.status, 401, '未登录访问统计应 401');
  const today = new Date().toISOString().slice(0, 10);
  ok(Number(await envErr.LETTERS.get('metric:err:' + today + ':create.bad_payload')) === 1,
    '创建失败应记录分类指标');
  ok(Number(await envErr.LETTERS.get('metric:err:' + today + ':create.photo_rejected')) === 1,
    '照片格式拒绝应记录分类指标');
  ok(Number(await envErr.LETTERS.get('metric:err:' + today + ':create.rate_limited')) === 1,
    '创建限流应记录分类指标');
  ok(Number(await envErr.LETTERS.get('metric:err:' + today + ':admin.unauthorized')) === 1,
    '后台未授权应记录分类指标');
  const { cookie: errCookie } = await loginAdmin(envErr);
  const errStats = await (await call(envErr, '/admin/api/stats', { headers: adminHeaders(errCookie) })).json();
  ok(errStats.errors && errStats.errors['create.bad_payload'] === 1 &&
    errStats.errors['create.photo_rejected'] === 1 &&
    errStats.errors['create.rate_limited'] === 1 &&
    errStats.errors['admin.unauthorized'] === 1, '总览统计应返回当日异常分类计数', JSON.stringify(errStats.errors));
  await eq(errStats.errorsDate, today, '总览统计应返回异常计数日期');
  await eq(errStats.truncated, false, '未超扫描上限时统计 truncated=false');

  // Turnstile 失败计数
  const envTs = await adminEnv({ TURNSTILE_SITE_KEY: 'k-test', TURNSTILE_SECRET: 's-test' });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('/siteverify')) {
      return new Response(JSON.stringify({ success: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('unexpected fetch');
  };
  try {
    const tsBad = await call(envTs, '/api/letters', {
      method: 'POST',
      body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves', turnstileToken: 'bad' },
    });
    await eq(tsBad.status, 403, 'Turnstile 失败应 403');
  } finally {
    // eslint-disable-next-line require-atomic-updates -- 测试结束恢复原始 fetch
    globalThis.fetch = realFetch;
  }
  ok(Number(await envTs.LETTERS.get('metric:err:' + today + ':create.turnstile_failed')) === 1,
    'Turnstile 失败应记录分类指标');

  // 4) 总览统计扫描 50 页后仍未完时返回 truncated 与 scannedPages
  const envT = await adminEnv();
  const { cookie: tCookie } = await loginAdmin(envT);
  const origList = envT.LETTERS.list.bind(envT.LETTERS);
  let fakePages = 0;
  envT.LETTERS.list = async (opts = {}) => {
    if (opts.prefix === 'admin:idx:') {
      fakePages++;
      return {
        keys: [{
          name: 'admin:idx:1700000000:fake' + fakePages,
          metadata: { i: 'fake' + String(fakePages).padStart(4, '0'), c: 1700000000, e: 0, m: null, x: 0, t: 'leaves', to: '', f: '', r: 0, risk: 'none', rv: 0, v: 0, a: 0, s: '' },
        }],
        list_complete: false,
        cursor: 'page' + fakePages,
      };
    }
    return origList(opts);
  };
  const truncStatsRes = await call(envT, '/admin/api/stats', { headers: adminHeaders(tCookie) });
  const truncStats = await truncStatsRes.json();
  await eq(truncStats.truncated, true, '超过 50 页扫描上限时统计应标记 truncated');
  await eq(truncStats.scannedPages, 50, '统计应返回实际扫描页数 50');
  await eq(truncStats.total, 50, '截断前应统计已扫描到的记录');
  envT.LETTERS.list = origList;
  const adminHtmlRes = await call(envT, '/admin', { headers: adminHeaders(tCookie) });
  const adminHtml = await adminHtmlRes.text();
  ok(adminHtml.includes('id="statsWarn"') && adminHtml.includes('统计未覆盖全部信件') &&
    adminHtml.includes('id="batchScope"') && adminHtml.includes('批量操作仅作用当前页已勾选的信件'),
    '后台页面缺统计截断警告或批量当前页说明');

  // 5) Durable Object 发号：并发创建不重复，且记录已发放 ID
  const fakeIds = new FakeCounters();
  const envId = makeEnv({ RATE_LIMIT: '100', COUNTERS: fakeIds });
  const idMade = await Promise.all([1, 2, 3, 4].map(i => create(envId, { m: '并发发号 ' + i })));
  const idVals = idMade.map(x => x.data && x.data.id);
  ok(idVals.every(x => /^[a-z0-9]{8}$/.test(x)), 'DO 发号应返回 8 位 ID', JSON.stringify(idVals));
  await eq(new Set(idVals).size, 4, 'DO 并发发号不应撞号');
  const idStore = fakeIds.stores.get('ids');
  ok(idStore && idVals.every(x => idStore.has('id:' + x)), 'DO 应记录已发放的 ID');
  const nowSec = Math.floor(Date.now() / 1000);
  const kvMap = new Map([['id:recent01', nowSec], ['id:old00002', nowSec - 100 * 86400]]);
  const counterObj = new Counters({
    storage: {
      async get(k) { return kvMap.get(k); },
      async put(k, v) { kvMap.set(k, v); },
      async delete(k) { kvMap.delete(k); },
      async list({ prefix = '', limit = 1000 } = {}) {
        const out = new Map();
        for (const [k, v] of kvMap) if (k.startsWith(prefix) && out.size < limit) out.set(k, v);
        return out;
      },
    },
  }, {});
  const reserveRes = await counterObj.fetch(new Request('https://counters.test/id/reserve', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
  const reserveData = await reserveRes.json();
  ok(reserveData.ok && /^[a-z0-9]{8}$/.test(reserveData.id), 'Counters /id/reserve 应返回 8 位 ID');
  ok(!kvMap.has('id:old00002'), 'DO 应清理超过 90 天的发号记录');
  ok(kvMap.has('id:recent01') && kvMap.has('id:' + reserveData.id), 'DO 不应误删近期发号记录');

  // 6) 导出 JSON/CSV 带筛选条件、截断状态、条数与响应头
  const envE = await adminEnv();
  const e1 = await create(envE, { to: '小满', from: '阿树', m: '第一封信。' });
  const e2 = await create(envE, { to: '别人', from: '路人', m: '另一封信。' });
  await eq(e1.res.status, 200, '导出样例信 1 创建成功');
  await eq(e2.res.status, 200, '导出样例信 2 创建成功');
  const { cookie: eCookie } = await loginAdmin(envE);
  const expJsonRes = await call(envE, '/admin/api/export?format=json&q=' + encodeURIComponent('小满'), {
    headers: adminHeaders(eCookie),
  });
  await eq(expJsonRes.status, 200, 'JSON 导出应 200');
  const expJson = await expJsonRes.json();
  ok(typeof expJson.exportedAt === 'string' && expJson.count === 1 && expJson.truncated === false &&
    expJson.limit === 1000 && expJson.filters === 'q=小满' &&
    Array.isArray(expJson.items) && expJson.items.length === 1 && expJson.items[0].to === '小满',
    'JSON 导出应带时间、条数、截断、上限、筛选条件与元数据', JSON.stringify({ c: expJson.count, f: expJson.filters }));
  await eq(expJsonRes.headers.get('x-export-count'), '1', 'JSON 导出响应头条数');
  await eq(expJsonRes.headers.get('x-export-truncated'), '0', 'JSON 导出响应头未截断');
  const expCsvRes = await call(envE, '/admin/api/export?format=csv', { headers: adminHeaders(eCookie) });
  await eq(expCsvRes.status, 200, 'CSV 导出应 200');
  const csvBytes = new Uint8Array(await expCsvRes.clone().arrayBuffer());
  ok(csvBytes[0] === 0xEF && csvBytes[1] === 0xBB && csvBytes[2] === 0xBF, 'CSV 应以 UTF-8 BOM 开头');
  const csvText = await expCsvRes.text();
  ok(csvText.startsWith('# 见信如树导出'), 'CSV 应以导出标题开头');
  ok(csvText.includes('# 导出时间：') && csvText.includes('# 筛选条件：无') &&
    csvText.includes('# 是否截断：否') && csvText.includes('# 实际条数：2'),
    'CSV 文件头应写导出时间、筛选条件、截断状态与实际条数');
  await eq(expCsvRes.headers.get('x-export-count'), '2', 'CSV 导出响应头条数');
  await eq(expCsvRes.headers.get('x-export-limit'), '1000', 'CSV 导出响应头上限');
  // 构造 1001 条索引模拟超过导出上限，确认 CSV 明确写截断
  let exportListCalls = 0;
  envE.LETTERS.list = async (opts = {}) => {
    if (opts.prefix === 'admin:idx:') {
      exportListCalls++;
      const keys = [];
      for (let i = 1; i <= 1001; i++) {
        const id = 's' + String(i).padStart(7, '0');
        keys.push({
          name: 'admin:idx:1700000000:' + id,
          metadata: { i: id, c: 1700000000, e: 0, m: null, x: 0, t: 'leaves', to: '甲', f: '乙', r: 0, risk: 'none', rv: 0, v: 0, a: 0, s: '摘要' },
        });
      }
      return { keys, list_complete: true };
    }
    return origList(opts);
  };
  const truncCsvRes = await call(envE, '/admin/api/export?format=csv', { headers: adminHeaders(eCookie) });
  await eq(truncCsvRes.status, 200, '超过上限时 CSV 导出仍应 200 并截断');
  const truncCsv = await truncCsvRes.text();
  await eq(truncCsvRes.headers.get('x-export-count'), '1000', '截断导出响应头条数应为上限 1000');
  await eq(truncCsvRes.headers.get('x-export-truncated'), '1', '截断导出响应头应标 1');
  ok(truncCsv.includes('# 是否截断：是（已达上限 1000 条，仅导出前 1000 条）') &&
    truncCsv.includes('# 实际条数：1000'), '截断 CSV 文件头应明确标注截断与实际条数');
  ok(exportListCalls === 1, '截断导出应在上限处停止扫描');
  envE.LETTERS.list = origList;

  // 7) 后台会话剩余时间接口与页面脚本
  const sessRes = await call(envE, '/admin/api/session', { headers: adminHeaders(eCookie) });
  const sess = await sessRes.json();
  const nowS = Math.floor(Date.now() / 1000);
  ok(sess.ok === true && sess.sessionTtl === 3600 && sess.expiresAt > nowS &&
    sess.remainingSec > 3000 && sess.remainingSec <= 3600, '会话接口应返回 expiresAt 与 remainingSec');
  ok(adminHtml.includes('id="sessionWarn"') && adminHtml.includes('id="reloginBtn"') &&
    adminHtml.includes('pollSession') && adminHtml.includes('setInterval(pollSession, 30000)') &&
    adminHtml.includes('300') && adminHtml.includes('shuxin-admin-pending-v1') &&
    adminHtml.includes('savePendingNote') && adminHtml.includes('restorePendingNote'),
    '后台页面缺会话到期提醒/备注暂存恢复');
  ok(adminHtml.includes('function apiOnce') && adminHtml.includes('allowRetry') &&
    adminHtml.includes('e.status >= 500') && adminHtml.includes('600'),
    '后台 GET 请求缺少一次短退避重试');
  ok(adminHtml.includes('exporting') && adminHtml.includes('AbortController') &&
    adminHtml.includes('x-export-truncated') && adminHtml.includes("'导出超时（20 秒）") &&
    adminHtml.includes('URL.revokeObjectURL'), '后台导出缺少超时中止、截断提示或 Blob 释放');
  ok(adminHtml.includes('已选 ') && adminHtml.includes('（当前页）') &&
    adminHtml.includes('批量操作仅作用当前页已勾选的信件'), '后台批量栏缺少仅当前页提示');

  // 8) 补建进度与字段完整性修复
  const envB = await adminEnv();
  const bLetter = await create(envB, { to: '补建', from: '测试', m: '旧信补建。' });
  const bId = bLetter.data.id;
  const { cookie: bCookie } = await loginAdmin(envB);
  const nowB = Math.floor(Date.now() / 1000);
  await envB.LETTERS.put('admin:backfill', JSON.stringify({
    stage: 'scanning', scanned: 4, total: 10, cursor: 'c1', startedAt: nowB, updatedAt: nowB,
  }));
  const prog = await (await call(envB, '/admin/api/backfill', { headers: adminHeaders(bCookie) })).json();
  ok(prog.indexing === true && prog.done === false && prog.stage === 'scanning' &&
    prog.scanned === 4 && prog.total === 10 && prog.remaining === 6,
    '补建状态应返回阶段与 X/Y 进度', JSON.stringify(prog));
  const rawMetaB = JSON.parse(await envB.LETTERS.get('admin:meta:' + bId));
  delete rawMetaB.risk;
  delete rawMetaB.snippet;
  delete rawMetaB.updatedAt;
  await envB.LETTERS.put('admin:meta:' + bId, JSON.stringify(rawMetaB));
  const idxKeysB = (await envB.LETTERS.list({ prefix: 'admin:idx:' })).keys;
  const idxKeyB = idxKeysB.find(k => k.metadata && k.metadata.i === bId).name;
  const brokenIdx = { ...idxKeysB.find(k => k.metadata && k.metadata.i === bId).metadata };
  delete brokenIdx.s;
  delete brokenIdx.a;
  delete brokenIdx.v;
  await envB.LETTERS.put(idxKeyB, '', { metadata: brokenIdx });
  const backfillStart = await call(envB, '/admin/api/backfill', { method: 'POST', headers: adminHeaders(bCookie), body: {} });
  await eq(backfillStart.status, 200, '启动补建应 200');
  const fixedMetaB = JSON.parse(await envB.LETTERS.get('admin:meta:' + bId));
  ok(['id', 'createdAt', 'expiresAt', 'revoked', 'locked', 'theme', 'to', 'from', 'snippet',
    'viewCount', 'maxViews', 'risk', 'adminNote', 'flaggedAt', 'updatedAt', 'lastAccessAt',
    'ipHash', 'userAgentHash', 'createdAtIso', 'reviewedAt'].every(k => Object.prototype.hasOwnProperty.call(fixedMetaB, k)),
  '补建应修复 admin:meta 缺失字段', JSON.stringify(Object.keys(fixedMetaB)));
  const fixedIdxB = (await envB.LETTERS.list({ prefix: 'admin:idx:' })).keys
    .find(k => k.metadata && k.metadata.i === bId).metadata;
  ok(['i', 'c', 'e', 'm', 'x', 't', 'to', 'f', 'r', 'risk', 'rv', 'v', 'a', 's']
    .every(k => Object.prototype.hasOwnProperty.call(fixedIdxB, k)),
  '补建应修复索引 metadata 缺失字段', JSON.stringify(Object.keys(fixedIdxB)));
  const doneProg = await (await call(envB, '/admin/api/backfill', { headers: adminHeaders(bCookie) })).json();
  await eq(doneProg.done, true, '补建完成后 done=true');
  await eq(doneProg.indexing, false, '补建完成后 indexing=false');
  await eq(doneProg.stage, 'done', '补建完成后 stage=done');
  await eq(doneProg.scanned, 1, '补建完成后已处理数 1');
  await eq(doneProg.total, 1, '补建完成后总数 1');
  await eq(doneProg.remaining, 0, '补建完成后剩余 0');
  const backfillStore = JSON.parse(await envB.LETTERS.get('admin:backfill'));
  ok(Number(backfillStore.repaired) >= 1, '补建应记录修复计数');
  const listBRes = await call(envB, '/admin/api/letters?limit=10', { headers: adminHeaders(bCookie) });
  const listB = await listBRes.json();
  ok(listB.backfill && listB.backfill.done === true && listB.backfill.total === 1,
    '后台列表应带补建进度信息');
}


async function testRound9TreePaperTheme() {
  // 1) 自定义上传照片的信件：后台主题显示/筛选/详情/导出均为“自定义”
  const env = await adminEnv();
  const photoL = await create(env, { to: '照片', from: '阿树', m: '这是一封带照片的信。', p: PHOTO120 }, { theme: 'leaves' });
  const plainL = await create(env, { to: '普通', from: '阿树', m: '这是一封普通信。' }, { theme: 'leaves' });
  await eq(photoL.res.status, 200, '带照片的信应创建成功');
  await eq(plainL.res.status, 200, '普通信应创建成功');
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  const list = await (await call(env, '/admin/api/letters?limit=20', { headers: H })).json();
  const pr = list.items.find(x => x.id === photoL.data.id);
  const nr = list.items.find(x => x.id === plainL.data.id);
  await eq(pr.theme, 'custom', '上传照片的信件后台列表主题应为“自定义”');
  await eq(pr.customTheme, true, '上传照片的信件应带 customTheme 标记');
  await eq(nr.theme, 'leaves', '没有照片的信件后台主题保持原主题');

  const onlyCustom = await (await call(env, '/admin/api/letters?theme=custom', { headers: H })).json();
  ok(onlyCustom.items.length === 1 && onlyCustom.items[0].id === photoL.data.id, '按“自定义”主题筛选只返回照片信');
  const onlyLeaves = await (await call(env, '/admin/api/letters?theme=leaves', { headers: H })).json();
  ok(onlyLeaves.items.length === 1 && onlyLeaves.items[0].id === plainL.data.id, '按内置主题筛选应排除自定义照片信');

  const detail = await (await call(env, '/admin/api/letters/' + photoL.data.id, { headers: H })).json();
  await eq(detail.theme, 'custom', '照片信详情主题应显示自定义');
  ok(detail.hasPhoto === true, '照片信详情仍标记 hasPhoto');

  const expJson = await (await call(env, '/admin/api/export?format=json&theme=custom', { headers: H })).json();
  ok(expJson.count === 1 && expJson.items[0].theme === 'custom', '导出 JSON 中照片信主题为自定义');
  const expCsv = await (await call(env, '/admin/api/export?format=csv&theme=custom', { headers: H })).text();
  ok(expCsv.includes(',custom,'), '导出 CSV 中照片信主题为自定义');

  const adminHtml = await (await call(env, '/admin', { headers: H })).text();
  ok(adminHtml.includes('<option value="custom">自定义</option>') && adminHtml.includes("custom:'自定义'"),
    '后台筛选与主题映射应包含“自定义”');

  // 2) 旧记录缺 customTheme / p 字段：补建时读取载荷识别照片并修复
  const envOld = await adminEnv();
  const oldPhoto = await create(envOld, { to: '旧照片', from: '树', m: '旧照片信补建。', p: PHOTO120 });
  const oldId = oldPhoto.data.id;
  const rawOld = JSON.parse(await envOld.LETTERS.get('admin:meta:' + oldId));
  delete rawOld.customTheme;
  await envOld.LETTERS.put('admin:meta:' + oldId, JSON.stringify(rawOld));
  const oldIdxKeys = (await envOld.LETTERS.list({ prefix: 'admin:idx:' })).keys;
  const oldIdxKey = oldIdxKeys.find(k => k.metadata && k.metadata.i === oldId).name;
  const oldIdxMeta = { ...oldIdxKeys.find(k => k.metadata && k.metadata.i === oldId).metadata };
  delete oldIdxMeta.p;
  await envOld.LETTERS.put(oldIdxKey, '', { metadata: oldIdxMeta });
  const { cookie: oldCookie } = await loginAdmin(envOld);
  await call(envOld, '/admin/api/backfill', { method: 'POST', headers: adminHeaders(oldCookie), body: {} });
  const fixedOld = JSON.parse(await envOld.LETTERS.get('admin:meta:' + oldId));
  await eq(fixedOld.customTheme, true, '补建应从载荷识别旧照片信并补上 customTheme');
  const fixedIdx = (await envOld.LETTERS.list({ prefix: 'admin:idx:' })).keys
    .find(k => k.metadata && k.metadata.i === oldId).metadata;
  await eq(fixedIdx.p, 1, '补建应修复索引 metadata 的 p 标记');

  // 3) 前端视觉与树形随机静态断言
  const artSrc = readFileSync(new URL('../public/js/art.js', import.meta.url), 'utf8');
  const treeSrc = readFileSync(new URL('../public/js/tree.js', import.meta.url), 'utf8');
  const appSrc = readFrontSrc();
  ok(artSrc.includes('function drawSnowBorder') && artSrc.includes('function drawWaveBorder') &&
    artSrc.includes('function drawPhotoBorder') &&
    appSrc.includes('paintPaper(paperArt, theme, { photo: state.photo ? state.photo.canvas : null })'),
    '雪林/海浪/照片内页边框缺失');
  ok(!artSrc.includes("theme.kind === 'snow' || theme.kind === 'wave'"), '雪林与海浪不应再走无装饰的 plain 内页');
  ok(artSrc.includes('getImageData(0, 0, pw, ph)') && artSrc.includes('sample(x / cols, y / rows)'),
    '照片内页边框应从上传图片取像素颜色');
  ok(treeSrc.includes('const shape = {') && treeSrc.includes('shape.lean') && treeSrc.includes('shape.highAngL') &&
    treeSrc.includes('clamp(ca, .38, Math.PI - .38)') && treeSrc.includes('clamp(cx + Math.cos(ca) * segLen, 12, this.w - 12)') &&
    treeSrc.includes('spread = .32 + R() * .18'), '树形缺少受控随机参数或边界限制');
  ok(appSrc.includes('function randomSeed') && appSrc.includes('seed: randomSeed()') &&
    !appSrc.includes('4242 + th.id.length * 17'), '长树应每次使用新的随机种子');
}


async function testRound10ReviewTier1() {
  // 1) 未配置管理员密钥时拒绝会话验签：旧版公开默认密钥伪造的 token 必须 401
  const envU = makeEnv();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ e: nowSec + 3600, n: 'abcdef12' })).toString('base64url');
  const oldKey = await crypto.subtle.importKey('raw', new TextEncoder().encode('shuxin-admin-session:unconfigured'),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const oldMac = await crypto.subtle.sign('HMAC', oldKey, new TextEncoder().encode(payload));
  const forged = payload + '.' + Buffer.from(oldMac).toString('base64url');
  const forgedRes = await call(envU, '/admin/api/stats', { headers: { cookie: 'shuxin_admin=' + forged } });
  await eq(forgedRes.status, 401, '未配置密钥时用旧默认串伪造的管理员会话必须被拒绝');
  await eq((await call(envU, '/admin/api/login', { method: 'POST', body: { password: 'x' } })).status, 503, '未配置管理员密码时登录仍 503');

  // 2) 限次信交付时原子消费；无凭证 /opened 不能替别人烧掉次数
  const envV = makeEnv();
  const once = (await create(envV, { m: '只看一次。' }, { maxViews: 1 })).data;
  const burn = await call(envV, '/api/letters/' + once.id + '/opened', { method: 'POST' });
  await eq(burn.status, 200, '限次信只调 /opened 应返回当前次数');
  await eq((await burn.json()).views, 0, '/opened 不再替限次信累加次数');
  const deliver = await call(envV, '/api/letters/' + once.id);
  await eq(deliver.status, 200, '限次信首次交付成功');
  await eq(JSON.parse(decodeURIComponent(deliver.headers.get('x-letter-meta'))).v, 1, '交付时原子记为 1 次');
  await eq((await call(envV, '/api/letters/' + once.id)).status, 410, '限次信再次交付 410');
  const afterBurn = await call(envV, '/api/letters/' + once.id + '/opened', { method: 'POST' });
  await eq(afterBurn.status, 410, '次数用完后 opened 返回 410');

  // 3) 原始 IP 不进入 KV key / DO 对象名，IP/UA 哈希为带用途分离的 HMAC
  const fake = new FakeCounters();
  const envI = await adminEnv({ RATE_LIMIT: '50', COUNTERS: fake });
  const rawIp = '203.0.113.55';
  const rawUa = 'Round10-Test-Agent/1.0';
  const made = await call(envI, '/api/letters', {
    method: 'POST',
    headers: { 'cf-connecting-ip': rawIp, 'user-agent': rawUa },
    body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(made.status, 200, '带 IP 的创建请求成功');
  const madeId = (await made.json()).id;
  const allKeys = [...envI.LETTERS.map.keys()];
  ok(!allKeys.some(k => k.includes(rawIp)), 'KV key 不含原始 IP');
  ok(![...fake.stores.keys()].some(k => k.includes(rawIp)), 'DO 对象名不含原始 IP');
  const adminRec = JSON.parse(await envI.LETTERS.get('admin:meta:' + madeId));
  ok(/^[a-f0-9]{32}$/.test(adminRec.ipHash) && adminRec.ipHash !== await (async () => {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ip:' + rawIp));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  })(), 'ipHash 为带密钥用途分离的 HMAC，不是无盐 SHA-256');
  ok(adminRec.userAgentHash !== [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ua:' + rawUa)))]
    .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32), 'userAgentHash 同样为 HMAC');
  const loginRes = await loginAdmin(envI, 'wrong', { 'cf-connecting-ip': rawIp });
  await eq(loginRes.res.status, 401, '登录失败正常返回 401');
  ok(![...envI.LETTERS.map.keys()].some(k => k.includes(rawIp)), '登录失败限流键同样不含原始 IP');

  // 4) 其他接口 JSON 体积上限：超限直接 413，不再整体读入
  const envB = await adminEnv();
  const lb = (await create(envB)).data;
  const { cookie: bc } = await loginAdmin(envB);
  const BH = adminHeaders(bc);
  const bigRevoke = await call(envB, '/api/letters/' + lb.id + '/revoke', {
    method: 'POST', body: { key: 'x'.repeat(5000) },
  });
  await eq(bigRevoke.status, 413, '撤回接口超大 JSON 应 413');
  await eq((await bigRevoke.json()).error, 'too_large', '撤回接口超限错误码');
  const bigManage = await call(envB, '/api/letters/' + lb.id + '/manage', {
    method: 'POST', body: { key: 'x'.repeat(5000) },
  });
  await eq(bigManage.status, 413, '管理接口超大 JSON 应 413');
  const bigLogin = await call(envB, '/admin/api/login', { method: 'POST', body: { password: 'x'.repeat(5000) } });
  await eq(bigLogin.status, 413, '登录接口超大 JSON 应 413');
  const bigNote = await call(envB, '/admin/api/letters/' + lb.id + '/note', {
    method: 'POST', headers: BH, body: { note: 'x'.repeat(20000) },
  });
  await eq(bigNote.status, 413, '备注接口超大 JSON 应 413');
  const bigBatch = await call(envB, '/admin/api/batch', {
    method: 'POST', headers: BH, body: { action: 'note', note: 'x'.repeat(70000), ids: [lb.id] },
  });
  await eq(bigBatch.status, 413, '批量接口超大 JSON 应 413');

  // 5) 物理清理删除失败：返回 partial + 待清理队列，后台访问时自动重试补齐
  const envP = await adminEnv();
  const { cookie: pc } = await loginAdmin(envP);
  const PH = adminHeaders(pc);
  const victim = (await create(envP, { m: '清理部分失败测试。' })).data;
  const origDel = envP.LETTERS.delete.bind(envP.LETTERS);
  let failOnce = true;
  envP.LETTERS.delete = async key => {
    if (failOnce && key === 'letter:' + victim.id) { failOnce = false; throw new Error('kv delete failed'); }
    return origDel(key);
  };
  const partial = await call(envP, '/admin/api/letters/' + victim.id + '/purge', { method: 'POST', headers: PH, body: {} });
  await eq(partial.status, 207, '删除部分失败时返回 207 partial');
  const pj = await partial.json();
  ok(pj.partial === true && pj.ok === false, '响应明确标记 partial');
  ok(!!(await envP.LETTERS.get('admin:purgeq:' + victim.id)), '失败项进入待清理队列');
  const pAudit = (await (await call(envP, '/admin/api/audit?letterId=' + victim.id, { headers: PH })).json()).items;
  ok(pAudit.some(x => x.action === 'letter_purged' && x.result === 'partial'), '审计记录标记 partial 而不是 ok');
  envP.LETTERS.delete = origDel;
  const stP = await (await call(envP, '/admin/api/stats', { headers: PH })).json();
  ok(stP.pendingPurges === 0, '后台统计触发重试后待清理队列清空', String(stP.pendingPurges));
  ok(!(await envP.LETTERS.get('letter:' + victim.id)) && !(await envP.LETTERS.get('admin:purgeq:' + victim.id)),
    '重试后残留键被删除、队列项移除');

  // 6) 导出扫满 50 页但未凑满上限：也必须标记 truncated，不能声称完整
  const envE = await adminEnv();
  const one = (await create(envE, { m: '截断测试信。' })).data;
  const { cookie: ec } = await loginAdmin(envE);
  const EH = adminHeaders(ec);
  const idxKey = [...envE.LETTERS.map.keys()].find(k => k.startsWith('admin:idx:') && k.endsWith(':' + one.id));
  const idxMeta = envE.LETTERS.map.get(idxKey).metadata;
  const origList = envE.LETTERS.list.bind(envE.LETTERS);
  let pagesServed = 0;
  envE.LETTERS.list = async opts => {
    const o = opts || {};
    if (o.prefix === 'admin:idx:') {
      pagesServed++;
      return { keys: [{ name: idxKey, metadata: idxMeta }], list_complete: false, cursor: 'p' + pagesServed };
    }
    return origList(o);
  };
  const expRes = await call(envE, '/admin/api/export?format=json', { headers: EH });
  envE.LETTERS.list = origList;
  await eq(expRes.status, 200, '50 页截断导出仍返回 200');
  await eq(expRes.headers.get('x-export-truncated'), '1', '扫满 50 页未扫完时响应头必须标截断');
  const expObj = await expRes.json();
  ok(expObj.truncated === true && pagesServed === 50, '导出 JSON 标记 truncated=true 且确实扫满 50 页');
  // 7) 健康检查接口 + 码点计数（emoji 不被 UTF-16 双字节克扣）
  const envH = makeEnv();
  const health = await call(envH, '/api/health');
  await eq(health.status, 200, '/api/health 应 200');
  const hj = await health.json();
  ok(hj.ok === true && hj.kv === true && String(hj.version) === '90', '健康检查返回 ok/kv/version');
  ok((await call(envH, '/api/health', { method: 'POST' })).status === 405, '/api/health 仅允许 GET');
  const offEnv = makeEnv();
  offEnv.LETTERS.get = async () => { throw new Error('kv down'); };
  ok((await call(offEnv, '/api/health')).status === 503, 'KV 不可读时健康检查 503');
  const emoji = await call(envH, '/api/letters', {
    method: 'POST', body: { payload: letterPayload({ to: '😀'.repeat(14), from: '🌲'.repeat(14), m: '😀'.repeat(300) }), enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(emoji.status, 200, '300 个 emoji 正文与 14 个 emoji 名字应按码点计数通过');
  const overEmoji = await call(envH, '/api/letters', {
    method: 'POST', body: { payload: letterPayload({ m: '😀'.repeat(301) }), enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(overEmoji.status, 400, '301 个 emoji 正文仍应拒绝');
}


async function testRound11ReviewFollowups() {
  const env = await adminEnv();
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 列表扫满 MAX_SCAN_PAGES 仍未凑满：返回 scanCapped + 下一游标，不假装完整
  await call(env, '/admin/api/stats', { headers: H });
  const origList = env.LETTERS.list.bind(env.LETTERS);
  let idxListCalls = 0;
  env.LETTERS.list = async opts => {
    const o = opts || {};
    if (o.prefix === 'admin:idx:') {
      idxListCalls++;
      return { keys: [], list_complete: false, cursor: 'scan-cursor-' + idxListCalls };
    }
    return origList(o);
  };
  const cappedRes = await call(env, '/admin/api/letters?q=no-such-keyword-zzz', { headers: H });
  env.LETTERS.list = origList;
  await eq(cappedRes.status, 200, '稀疏筛选扫满扫描上限仍应 200');
  const capped = await cappedRes.json();
  ok(capped.scanCapped === true && capped.scannedPages === 25 && !!capped.nextCursor,
    '列表扫满 25 段未凑满应标 scanCapped 且带 nextCursor 继续扫描');
  ok(idxListCalls === 25, '列表单次最多扫描 25 段索引');

  // 审计日志游标分页：多页遍历不重不漏，返回 scannedPages
  const a = (await create(env, { m: '审计分页一' })).data;
  await create(env, { m: '审计分页二' });
  for (let i = 0; i < 5; i++) {
    await call(env, '/admin/api/letters/' + a.id + '/note', { method: 'POST', headers: H, body: { note: '分页备注' + i } });
  }
  const seenAudit = [];
  let acur = null, apages = 0;
  do {
    const q = '/admin/api/audit?limit=2' + (acur ? '&cursor=' + encodeURIComponent(acur) : '');
    const pg = await (await call(env, q, { headers: H })).json();
    ok(Array.isArray(pg.items) && pg.scannedPages >= 1, '审计分页返回 scannedPages');
    for (const x of pg.items) seenAudit.push(x.id);
    acur = pg.nextCursor;
    apages++;
  } while (acur && apages < 20);
  ok(seenAudit.length >= 6 && new Set(seenAudit).size === seenAudit.length, '审计日志游标分页多页加载不重不漏');
  ok(apages >= 2, '审计日志分页确实跨多页');

  // 最近访问改为索引 metadata a 字段，不再写全局单键（避免并发覆盖）
  const opened = (await create(env, { m: '最近访问索引口径' })).data;
  await call(env, '/api/letters/' + opened.id + '/opened', { method: 'POST' });
  ok(!(await env.LETTERS.get('admin:lastAccess')) && !(await env.LETTERS.get('admin:lastAccessId')),
    '打开不再写全局 admin:lastAccess 单键');
  const st = await (await call(env, '/admin/api/stats', { headers: H })).json();
  ok(st.latestAccessed > 0, '总览最近访问时间从索引 metadata 汇总得到');
  ok(st.indexMetaBudget === 1024 && st.indexMetaMaxBytes > 0 && st.indexMetaMaxBytes <= 1024,
    '总览返回索引 metadata 体积监控且在 KV 上限内');
  const idxKey = [...env.LETTERS.map.keys()].find(k => k.startsWith('admin:idx:') && k.endsWith(':' + opened.id));
  const idxMeta = env.LETTERS.map.get(idxKey).metadata;
  ok(Number(idxMeta.a) > 0, '打开后索引 metadata a 更新为最近访问时间');
  ok(new TextEncoder().encode(JSON.stringify(idxMeta)).length <= 1024, '索引 metadata 实际体积不超过 KV 1024 字节');

  // 长名字 + emoji 摘要的索引 metadata 仍在预算内
  const big = (await create(env, { to: '😀'.repeat(14), from: '🌲'.repeat(14), m: '🙂'.repeat(300) })).data;
  const bigKey = [...env.LETTERS.map.keys()].find(k => k.startsWith('admin:idx:') && k.endsWith(':' + big.id));
  const bigMetaBytes = new TextEncoder().encode(JSON.stringify(env.LETTERS.map.get(bigKey).metadata)).length;
  ok(bigMetaBytes <= 1024, '长名字 + emoji 摘要的索引 metadata 不超过 1024 字节', String(bigMetaBytes));

  // 清理最近打开的信后，总览不残留它的访问时间
  await call(env, '/admin/api/letters/' + opened.id + '/purge', { method: 'POST', headers: H, body: {} });
  const st2 = await (await call(env, '/admin/api/stats', { headers: H })).json();
  await eq(st2.latestAccessed, null, '清理最近访问的信后总览不残留旧时间');
}

async function testRound12UxReview() {
  const appSrc = readFrontSrc();
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const artSrc = readFileSync(new URL('../public/js/art.js', import.meta.url), 'utf8');
  const privacy = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');

  // 1) 占位提示改由 data-empty 控制，contenteditable 残留 <br> 时不再与输入叠合
  ok(html.includes('id="toName" data-empty="true"') && html.includes('id="fromName" data-empty="true"'),
    '收信人/署名占位提示缺少 data-empty 初始状态');
  ok(appSrc.includes('function syncNameEmpty') && appSrc.includes("el.dataset.empty =") &&
    appSrc.includes('syncNameEmpty(toName);') && appSrc.includes('syncNameEmpty(fromName);'),
    '前端未在字数同步时维护占位提示显隐');
  ok(css.includes('.writing .name[data-empty="true"]::before') && css.includes('pointer-events:none;') &&
    !css.includes('.writing .name:empty::before{'), '占位提示应只跟 data-empty 状态显示，避免与输入叠合');
  // 2) 字数统计行与小乌龙：统计行上移/垫底，小鸟与横枝上移让位
  const countsRule = (css.match(/\.writing \.counts\{[\s\S]*?\}/) || [''])[0];
  ok(countsRule.includes('background:rgba(255,255,255,.58)') && countsRule.includes('padding:3px 6px') &&
    countsRule.includes('max-width:calc(100% - 100px)'), '字数统计缺少垫底背景或宽度限制');
  ok(artSrc.includes('bird(ctx, w - 58, h - 62, pp.bird, pp)') && artSrc.includes('for (let i = -8; i <= 22; i++)') &&
    artSrc.includes('[[-7, -2], [-5, -4], [18, -4], [21, -2]]'),
    '信纸底部小鸟横枝应缩短左侧，给字数统计行让出位置');
  // 3) 草稿离开：站内自定义确认，浏览器原生拦截只在有实质内容时触发
  ok(html.includes('id="leaveDialog"') && html.includes('id="leaveKeep"') && html.includes('id="leaveDiscard"') &&
    html.includes('id="leaveStay"'), '离开草稿确认缺少站内对话框');

  const workFn = (appSrc.match(/function hasUnsavedWork\(\) \{[\s\S]*?\n\}/) || [''])[0];
  ok(workFn.includes('letter.value.trim()') && !workFn.includes("state.phase === 'writing'"),
    '空白写信页不应触发离开拦截，只有实质内容才提示');
  ok(appSrc.includes("e.target.closest('a[href]')") && appSrc.includes('openLeave(url.href)') &&
    appSrc.includes('leaveApproved') && appSrc.includes("if (leaveApproved || !hasUnsavedWork()) return;"),
    '站内链接离开应走自定义确认并放行已确认的跳转');
  ok(appSrc.includes("$('#leaveKeep').addEventListener('click', () => {\n  saveDraft();\n  goPendingHref();") &&
    appSrc.includes("$('#leaveDiscard').addEventListener('click', () => {\n  clearDraft();\n  goPendingHref();"),
    '离开确认应区分保留草稿与放弃草稿');
  // 4) 帮助弹窗关闭：先移走焦点再 close，延时焦点回调检查弹窗仍打开且有布局
  ok(appSrc.includes('function visibleInDialog') && appSrc.includes('function trapDialogTab') &&
    appSrc.includes('if (active && helpDialog.contains(active)') && appSrc.includes('helpFocusTimer') &&
    appSrc.includes('if (!helpDialog.open) return;'), '帮助弹窗关闭缺少焦点回收与布局保护');
  // 5) 一言兜底：启动即显示内置句子，外部超时/失败/空返回仍保留
  ok(appSrc.includes('const FALLBACK_QUOTES = [') && appSrc.includes('function localQuote') &&
    appSrc.includes('function applyFallbackQuote') && appSrc.includes('applyFallbackQuote();'),
    '顶部一言缺少内置兜底句子');
  ok(privacy.includes('站长寄语') && privacy.includes('不向第三方请求') && !appSrc.includes('hitokoto.cn'),
    '顶部短句应为站长寄语本地轮播、无第三方请求');
  // 6) 深色模式：跟随系统，信纸保持浅色纸张保证文字对比度
  ok(html.includes('<meta name="color-scheme" content="light dark" />') &&
    html.includes('media="(prefers-color-scheme: dark)"') &&
    privacy.includes('<meta name="color-scheme" content="light dark" />'), '页面应声明浅色/深色配色与主题色');
  const darkBlock = (css.match(/@media \(prefers-color-scheme: dark\)\{[\s\S]*\n\}/) || [''])[0];
  ok(darkBlock.includes('color-scheme:dark') && darkBlock.includes('--page:#15171a') &&
    darkBlock.includes('.face-front,.print{background:#fff}') && darkBlock.includes('.share-opts,.share-link{background:rgba(26,29,34,.96)'),
    '深色模式缺少页面配色或信纸/面板适配');
  ok(privacy.includes('@media (prefers-color-scheme: dark)') && privacy.includes('color-scheme:light dark'),
    '隐私页缺少深色模式');
  // 7) 主题色块无可见小字，aria-label 保留无障碍
  for (const n of ['绿叶', '粉樱', '银杏', '枫红', '雪林', '海浪']) {
    ok(html.includes('aria-label="' + n + '"'), '主题色块缺少 aria-label：' + n);
  }
  ok(!css.includes('.swatch::after{') && css.includes('padding-bottom:4px'),
    '主题色块仍有可见小字样式或留白未收紧');
  // 8) 桌面阅读纵向节奏收紧
  ok(/\.app\[data-mode="read"\] \.card-box\{top:47%\}/.test(css) &&
    /\.read-dock\{bottom:max\(72px/.test(css), '桌面阅读页未收紧信纸与底部按钮的间距');
}

async function testRound13ReviewOps() {
  const appSrc = readFrontSrc();
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const adminSrc = readFileSync(new URL('../worker/admin-page.js', import.meta.url), 'utf8');
  const privacy = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  const workerSrc = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const day = new Date().toISOString().slice(0, 10);

  const env = await adminEnv({ COUNTERS: new FakeCounters(), RATE_LIMIT: '500' });
  const { cookie } = await loginAdmin(env);
  const H = adminHeaders(cookie);

  // 1) 索引 metadata 超预算策略：先截断摘要、再清空姓名、固定字段仍超过则拒绝写入
  const baseRec = {
    id: 'abcd1234', createdAt: 1700000000, expiresAt: null, maxViews: null, locked: false,
    theme: 'leaves', customTheme: false, to: '小满', from: '阿树', revoked: false,
    risk: 'none', reviewedAt: null, viewCount: 0, lastAccessAt: null, snippet: '摘'.repeat(600),
  };
  const fittedSnippet = fitIndexMeta({ ...baseRec, snippet: '摘'.repeat(600) });
  const bytesOf = o => new TextEncoder().encode(JSON.stringify(o)).length;
  ok(bytesOf(fittedSnippet) <= 1024, '超长摘要 metadata 截断后应不超过 1024 字节');
  ok(fittedSnippet.to === '小满' && fittedSnippet.f === '阿树' && fittedSnippet.s.length < 400,
    '仅摘要超预算时应优先截断摘要，保留姓名');
  const fittedNames = fitIndexMeta({ ...baseRec, snippet: '短摘要', to: '名'.repeat(300), from: '署'.repeat(300) });
  ok(bytesOf(fittedNames) <= 1024 && fittedNames.to === '' && fittedNames.f === '',
    '姓名超预算时应清空收件人/署名，保证 metadata 不超 1024 字节');
  let overflowThrew = false;
  try { fitIndexMeta({ ...baseRec, id: 'x'.repeat(2000) }); } catch (e) { overflowThrew = /index_meta_overflow/.test(String(e && e.message)); }
  ok(overflowThrew, '固定字段仍超预算时应抛错拒绝写入，而不是交给 KV 失败');

  // 2) WebP 结构/码流校验加固：有效样例通过，截断/坏起始码/尾部垃圾/尺寸超预算被拒
  const webpBytes = Buffer.from(PHOTO_WEBP.split(',')[1], 'base64');
  const webpDims = inspectWebp(new Uint8Array(webpBytes));
  ok(webpDims && webpDims.w === 120 && webpDims.h === 160, '有效 WebP 样例应通过结构校验');
  const dataUrlOf = buf => 'data:image/webp;base64,' + Buffer.from(buf).toString('base64');
  const mutateWebp = fn => { const b = Buffer.from(webpBytes); fn(b); return dataUrlOf(b); };
  const badWebps = [
    ['截断 RIFF', mutateWebp(b => { b.writeUInt32LE(200, 4); })],
    ['关键帧起始码错误', mutateWebp(b => { b[23] = 0x00; })],
    ['尾部追加垃圾', dataUrlOf(Buffer.concat([webpBytes, Buffer.from([0x7f, 0x7f])]))],
    ['宽度超过 120', mutateWebp(b => { b[26] = 0xc8; b[27] = 0x00; })],
    ['首分区大小越界', mutateWebp(b => { b[20] = 0x00; b[21] = 0x00; b[22] = 0x01; })],
  ];
  for (const [name, p] of badWebps) {
    ok(inspectWebp(new Uint8Array(Buffer.from(p.split(',')[1], 'base64'))) === null, 'WebP ' + name + ' 应被结构校验拒绝');
    const bad = await create(env, { p });
    ok(bad.res.status === 400 && bad.data && bad.data.error === 'bad_payload', 'WebP ' + name + ' 创建应 400');
  }
  const okWebp = await create(env, { p: PHOTO_WEBP });
  await eq(okWebp.res.status, 200, '有效 WebP 照片仍应创建成功');

  // 3) 无效访问/错误密码/过期/撤回/限次分类指标
  await eq((await call(env, '/api/letters/zzzzzzzz')).status, 404, '无效 ID 应 404');
  await eq((await call(env, '/api/letters/zzzzzzzz/opened', { method: 'POST' })).status, 404, '无效 ID 打开上报应 404');
  const live = (await create(env)).data;
  await eq((await call(env, '/api/letters/' + live.id + '/revoke', { method: 'POST', body: { key: 'wrong-key' } })).status, 403, '错误管理密钥撤回应 403');
  await eq((await call(env, '/api/letters/' + live.id + '/manage', { method: 'POST', body: { key: 'wrong-key' } })).status, 403, '错误管理密钥管理接口应 403');
  await eq((await call(env, '/api/letters/' + live.id + '/revoke', { method: 'POST', body: { key: live.key } })).status, 200, '正确管理密钥应可撤回');
  await eq((await call(env, '/api/letters/' + live.id)).status, 410, '已撤回信件读取应 410');
  const exp = (await create(env)).data;
  const expGot = await env.LETTERS.getWithMetadata('letter:' + exp.id);
  await env.LETTERS.put('letter:' + exp.id, expGot.value, { metadata: { ...expGot.metadata, e: 1 } });
  await eq((await call(env, '/api/letters/' + exp.id)).status, 410, '已过期信件读取应 410');
  const once = (await create(env, {}, { maxViews: 1 })).data;
  await eq((await call(env, '/api/letters/' + once.id)).status, 200, '只看一次首次交付应 200');
  await eq((await call(env, '/api/letters/' + once.id)).status, 410, '只看一次第二次交付应 410');
  const metricVal = async code => Number(await env.LETTERS.get('metric:err:' + day + ':' + code)) || 0;
  ok((await metricVal('view.invalid_id')) >= 1 && (await metricVal('open.invalid_id')) >= 1, '无效 ID 访问应分类计数');
  ok((await metricVal('view.revoked')) >= 1 && (await metricVal('view.expired')) >= 1 && (await metricVal('view.limit')) >= 1,
    '撤回/过期/次数用完访问应分类计数');
  ok((await metricVal('revoke.forbidden')) >= 1 && (await metricVal('manage.forbidden')) >= 1, '错误管理密钥应分类计数');
  ok((await metricVal('create.photo_rejected')) >= badWebps.length, '畸形照片创建失败应计入 create.photo_rejected');

  // 4) 客户端短代码上报：校验/截断/限流/统计汇总
  const telOk = await call(env, '/api/telemetry', {
    method: 'POST', body: { events: [{ code: 'api_timeout', n: 2 }, { code: 'font_failed', n: 1 }, { code: 'api_timeout', n: 1 }, { code: 'BAD CODE', n: 9 }] },
  });
  await eq(telOk.status, 200, '客户端上报应 200');
  await eq(Number(await env.LETTERS.get('metric:client:' + day + ':api_timeout')), 3, '同一代码应累加计数');
  await eq(Number(await env.LETTERS.get('metric:client:' + day + ':font_failed')), 1, '客户端字体失败应计数');
  ok(!(await env.LETTERS.get('metric:client:' + day + ':' + 'bad_code')), '非法代码不应写入指标');
  await eq((await call(env, '/api/telemetry')).status, 405, 'GET /api/telemetry 应 405');
  await eq((await call(env, '/api/telemetry', { method: 'POST', body: { events: [] , junk: 'x'.repeat(5000) } })).status, 413, '超长上报体应 413');
  const tooMany = await call(env, '/api/telemetry', { method: 'POST', body: { events: Array.from({ length: 13 }, () => ({ code: 'js_error', n: 1 })) } });
  await eq(tooMany.status, 413, '单次上报过多代码应 413');
  const telIp = { 'cf-connecting-ip': '203.0.113.77' };
  let limitedHit = false;
  for (let i = 0; i < 31; i++) {
    const r = await (await call(env, '/api/telemetry', { method: 'POST', headers: telIp, body: { events: [{ code: 'offline', n: 1 }] } })).json();
    if (r && r.limited) { limitedHit = true; break; }
  }
  ok(limitedHit, '客户端上报应按 IP 每分钟限流');

  // 5) 运行健康：Turnstile 未启用/DO/索引/错误指标/清理队列，以及配置接口字段
  const cfg = await (await call(env, '/api/config')).json();
  ok(cfg.counters === true && cfg.version === '90', '/api/config 应返回计数模块状态与版本');
  await eq((await call(env, '/admin/api/health')).status, 401, '健康接口需管理员登录');
  await env.LETTERS.put('metric:client:' + day + ':unlock_failed', '60', { expirationTtl: 600 });
  const st = await (await call(env, '/admin/api/stats', { headers: H })).json();
  ok(st.health && st.health.turnstile && st.health.turnstile.enabled === false, '总览健康应显式标记 Turnstile 未启用');
  ok(st.health.issues.some(i => i.code === 'turnstile_disabled') && st.health.counters.reachable === true,
    '健康问题应包含 Turnstile 未启用，DO 探针应正常');
  ok(typeof st.indexMetaMaxId === 'string' && st.indexMetaMaxId.length >= 6, '总览应返回 metadata 体积最大记录 id');
  ok(st.clientErrors && Number(st.clientErrors.api_timeout) === 3 && st.errors['view.invalid_id'] >= 1,
    '总览应汇总客户端上报与无效访问指标');
  const snapRaw = await env.LETTERS.get('admin:health:snapshot');
  ok(!!snapRaw && JSON.parse(snapRaw).indexMetaMaxId === st.indexMetaMaxId, '总览应保存健康快照供轻量健康接口使用');

  const health = await (await call(env, '/admin/api/health', { headers: H })).json();
  ok(health.status === 'degraded' && health.issues.some(i => i.code === 'client_error_spike') &&
    health.counters.bound === true && health.turnstile.enabled === false &&
    health.index.available === true && health.index.metaMaxId === st.indexMetaMaxId,
    '轻量健康接口应返回 DO/Turnstile/索引快照并识别客户端错误突增');
  const clean = await adminEnv({ COUNTERS: new FakeCounters(), TURNSTILE_SITE_KEY: 'site-key', TURNSTILE_SECRET: 'secret-key' });
  const cleanLogin = await loginAdmin(clean);
  const hClean = await (await call(clean, '/admin/api/health', { headers: adminHeaders(cleanLogin.cookie) })).json();
  ok(hClean.status === 'ok' && hClean.turnstile.enabled === true && hClean.issues.length === 0,
    'DO 与 Turnstile 均正常且无错误时健康状态应为 ok');
  await env.LETTERS.put('admin:health:snapshot', JSON.stringify({
    at: Math.floor(Date.now() / 1000), indexMetaMaxBytes: 900, indexMetaMaxId: 'abcd1234', truncated: true, scannedPages: 50, pendingPurges: 1,
  }), { expirationTtl: 3600 });
  const healthWarn = await (await call(env, '/admin/api/health', { headers: H })).json();
  ok(healthWarn.issues.some(i => i.code === 'index_meta_near_budget' && i.message.includes('abcd1234')) &&
    healthWarn.issues.some(i => i.code === 'index_scan_truncated'), '健康接口应提示 metadata 接近预算与扫描截断');
  await env.LETTERS.put('admin:health:snapshot', JSON.stringify({
    at: Math.floor(Date.now() / 1000), indexMetaMaxBytes: 1200, indexMetaMaxId: 'abcd1234', truncated: false, scannedPages: 3, pendingPurges: 0,
  }), { expirationTtl: 3600 });
  await env.LETTERS.put('metric:err:' + day + ':view.invalid_id', '40');
  const healthBad = await (await call(env, '/admin/api/health', { headers: H })).json();
  ok(healthBad.status === 'degraded' && healthBad.issues.some(i => i.code === 'index_meta_over_budget') &&
    healthBad.issues.some(i => i.code === 'error_spike'), '健康接口应识别超预算与错误指标突增');

  // 未绑定 DO 与 Turnstile 半配置时也要显式提示
  const noDo = await adminEnv();
  const noDoLogin = await loginAdmin(noDo);
  const hNoDo = await (await call(noDo, '/admin/api/health', { headers: adminHeaders(noDoLogin.cookie) })).json();
  ok(hNoDo.counters.bound === false && hNoDo.issues.some(i => i.code === 'counters_unbound'), '未绑定 DO 时健康接口应提示近似计数');
  ok(hNoDo.issues.some(i => i.code === 'turnstile_disabled' && i.level === 'warn'), 'Turnstile 未启用应作为健康提醒显式展示');
  const partial = await adminEnv({ TURNSTILE_SITE_KEY: 'only-site-key' });
  const pLogin = await loginAdmin(partial);
  const hPartial = await (await call(partial, '/admin/api/health', { headers: adminHeaders(pLogin.cookie) })).json();
  ok(hPartial.turnstile.partial === true && hPartial.issues.some(i => i.code === 'turnstile_partial'), 'Turnstile 半配置应显式提示未启用');

  // 6) 静态结构：健康视图/分享前提示/长链接风险/一言缓存/SW 离线与更新/树模块按需加载/遥测接线
  ok(html.includes('id="shareRisk"') && html.includes('链接就是钥匙') && css.includes('.share-risk{'),
    '分享面板应在生成链接前展示访问权限与选项提示');
  ok(appSrc.includes('浏览器历史和剪贴板') && appSrc.includes('long_link_fallback') && workerSrc.includes("bumpErrorMetric(env, ctx, 'view.invalid_id')"),
    '长链接降级风险提示或无效访问分类指标缺失');
  ok(appSrc.includes('站长寄语本地轮播') && !appSrc.includes('v1.hitokoto'), '顶部短句应本地轮播不请求第三方');
  ok(appSrc.includes('function flushTelemetry') && appSrc.includes("fetch('/api/telemetry'") &&
    appSrc.includes("reportClientError('unlock_failed')") && appSrc.includes("reportClientError('font_failed')") &&
    appSrc.includes("reportClientError('sw_updated')") && appSrc.includes("reportClientError('counters_degraded')") &&
    appSrc.includes("reportClientError('offline_start')"), '前端错误可观测性代码不完整');
  ok(appSrc.includes('function ensureFx') && appSrc.includes("import('./tree.js?v=90')") &&
    appSrc.includes('function scheduleTreeLoad') && !html.includes('js/tree.js?v='),
    'tree.js 应改为按需动态加载且不在首页预加载');
  ok(css.includes('@media (min-width:640px) and (min-height:900px)') && css.includes('.card-box{top:50%}') &&
    css.includes('.read-dock{bottom:max(96px'), '高屏桌面阅读纵向节奏未进一步收紧');
  ok(html.includes('id="updateBar"') && html.includes('id="updateBtn"') && css.includes('.update-bar{') &&
    appSrc.includes("reg.addEventListener('updatefound'") && swSrc.includes('OFFLINE_HTML') &&
    swSrc.includes('shuxin-v75') && swSrc.includes("statusText: 'offline'"), 'SW 离线降级/新版本提示条不完整');
  ok(adminSrc.includes('id="healthCard"') && adminSrc.includes('id="healthRefresh"') &&
    adminSrc.includes('function renderHealth') && adminSrc.includes('当前未启用 Turnstile') &&
    adminSrc.includes('indexMetaMaxId') && adminSrc.includes('clientErrors'), '后台缺少运行健康视图');
  ok(privacy.includes('短代码计数') && privacy.includes('sessionStorage'), '隐私说明应同步客户端上报告知');
}

/* ---------- 第十四轮：仓库工程与 CI / 预览保护 / 扩容阈值 / 灾备演练 ---------- */
async function testRound14EngineeringAndDr() {
  // 1) 预览环境（*.workers.dev 或 PREVIEW_READONLY=1）禁止所有写接口
  const preview = await adminEnv({ PREVIEW_READONLY: '' });
  const previewId = (await create(preview)).data.id;
  const pvBase = 'https://pr-14-shuxin.example.workers.dev';
  const blocked = [
    ['POST /api/letters', '/api/letters', { method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' } }],
    ['POST /api/letters/:id/opened', '/api/letters/' + previewId + '/opened', { method: 'POST' }],
    ['POST /api/letters/:id/revoke', '/api/letters/' + previewId + '/revoke', { method: 'POST', body: { key: 'x' } }],
    ['POST /api/telemetry', '/api/telemetry', { method: 'POST', body: { events: [{ code: 'offline', n: 1 }] } }],
    ['POST /admin/api/login', '/admin/api/login', { method: 'POST', body: { password: ADMIN_PASS } }],
  ];
  for (const [name, path, opts] of blocked) {
    const r = await callAt(pvBase, preview, path, opts);
    const d = await r.json().catch(() => ({}));
    ok(r.status === 403 && d.error === 'preview_readonly' && r.headers.get('x-shuxin-preview') === 'readonly',
      `预览环境应拒绝 ${name} 写入`, `${r.status} ${JSON.stringify(d)}`);
  }
  ok((await callAt(pvBase, preview, '/api/health')).status === 200, '预览环境仍允许只读健康检查');
  ok((await callAt(pvBase, preview, '/api/config')).status === 200, '预览环境仍允许只读配置接口');
  ok((await callAt(pvBase, preview, '/api/letters/' + previewId)).status === 200, '预览环境仍允许只读读取信件');
  const prodBase = 'https://caducous.indevs.in';
  ok((await callAt(prodBase, await adminEnv(), '/api/letters', {
    method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
  })).status === 200, '生产自定义域仍允许创建');
  ok((await callAt('http://127.0.0.1:8787', await adminEnv(), '/api/letters', {
    method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
  })).status === 200, '本地开发地址仍允许创建');
  const forced = await adminEnv({ PREVIEW_READONLY: '1' });
  ok((await callAt(prodBase, forced, '/api/letters', {
    method: 'POST', body: { payload: letterPayload(), enc: 0, expires: '30d', theme: 'leaves' },
  })).status === 403, '显式 PREVIEW_READONLY=1 时生产域也只读');

  // 2) 索引扩容阈值提示：扫描到约 4 万封时进入健康提醒
  const scaleEnv = await adminEnv({ COUNTERS: new FakeCounters() });
  const scaleLogin = await loginAdmin(scaleEnv);
  await scaleEnv.LETTERS.put('admin:health:snapshot', JSON.stringify({
    at: Math.floor(Date.now() / 1000),
    indexMetaMaxBytes: 300,
    indexMetaMaxId: 'scale000',
    truncated: false,
    scannedPages: 40,
    pendingPurges: 0,
    total: 40000,
  }), { expirationTtl: 3600 });
  const scaleHealth = await (await call(scaleEnv, '/admin/api/health', { headers: adminHeaders(scaleLogin.cookie) })).json();
  ok(scaleHealth.issues.some(i => i.code === 'index_scale_near_limit') &&
    scaleHealth.index.letterCount === 40000 && scaleHealth.index.scaleWarnAt === 40000,
    '索引扫描接近 5 万条时应提示迁移 D1 / DO 有序索引');

  // 3) KV 恢复 + DO 重置演练（内存模拟）：已存信件可读、打开次数以 KV 镜像为基数继续累加、
  //    新发号不会撞上已存 ID、限流计数重置不影响已存信件
  const source = await adminEnv({ COUNTERS: new FakeCounters() });
  const made = await create(source, {}, { maxViews: undefined });
  const oldId = made.data.id;
  await call(source, '/api/letters/' + oldId + '/opened', { method: 'POST' });
  await call(source, '/api/letters/' + oldId + '/opened', { method: 'POST' });
  await eq(Number(await source.LETTERS.get('views:' + oldId)), 2, '演练前 KV 镜像打开次数应为 2');

  const mirror = new Map();
  for (const [k, v] of source.LETTERS.map) mirror.set(k, { value: v.value, metadata: v.metadata ? JSON.parse(JSON.stringify(v.metadata)) : null });

  const restored = await adminEnv({ COUNTERS: new FakeCounters() });
  for (const [k, v] of mirror) {
    restored.LETTERS.map.set(k, { value: v.value, metadata: v.metadata });
    const exp = source.LETTERS.expiry.get(k);
    if (exp) restored.LETTERS.expiry.set(k, exp);
  }
  // DO 是全新的（FakeCounters 无任何历史），模拟灾难恢复后 DO 重置
  const readBack = await call(restored, '/api/letters/' + oldId);
  await eq(readBack.status, 200, 'KV 恢复 + DO 重置后旧短链仍可读取');
  const readHead = JSON.parse(decodeURIComponent(readBack.headers.get('x-letter-meta')));
  await eq(readHead.v, 2, '恢复后读取展示的打开次数以 KV 镜像为基数');

  const afterOpen = await call(restored, '/api/letters/' + oldId + '/opened', { method: 'POST' });
  await eq(afterOpen.status, 200, '恢复后打开上报应成功');
  await eq(Number(await restored.LETTERS.get('views:' + oldId)), 3, 'DO 重置后打开次数从 KV 镜像 2 继续累加到 3');

  const nextLetter = await create(restored, { m: '灾备演练后的新信' });
  await eq(nextLetter.res.status, 200, '恢复后仍可正常创建新信');
  ok(nextLetter.data.id !== oldId, 'DO 重置后新发号不应与已存信件 ID 相同');
  await eq((await call(restored, '/api/letters/' + oldId)).status, 200, '新信写入后旧信仍然可读');
  await eq((await call(restored, '/api/letters/' + nextLetter.data.id)).status, 200, '新信写入后新短链可读');

  // 预览只读与灾备脚本/文档的静态结构断言
  const appSrc = readFrontSrc();
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const workerSrc = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  ok(appSrc.includes('preview_readonly') && appSrc.includes("location.hostname === 'localhost'"),
    '前端应展示预览只读提示并在 localhost 启用 SW');
  ok(workerSrc.includes('function isPreviewHost') && workerSrc.includes('INDEX_SCALE_WARN') &&
    workerSrc.includes('index_scale_near_limit'), 'Worker 缺少预览只读保护或扩容阈值提示');
  ok(swSrc.includes('shuxin-v75'), 'SW 缓存版本应升级到 shuxin-v75');
}

/* ---------- 第十五轮：后台 N+1 优化 / 多管理员角色 ---------- */
async function testRound15AdminPerfAndRoles() {
  // A3：列表/导出优先用索引 metadata，不再逐条读取 admin:meta
  const env = await adminEnv();
  const l1 = await create(env, { to: '甲', from: '乙', m: '第一封。' });
  const l2 = await create(env, { to: '丙', from: '丁', m: '第二封。' });
  const id1 = l1.data.id;
  const { cookie } = await loginAdmin(env);
  const noteRes = await call(env, '/admin/api/letters/' + id1 + '/note', {
    method: 'POST', headers: adminHeaders(cookie), body: { mode: 'replace', note: '重点备注内容' },
  });
  await eq(noteRes.status, 200, '备注写入应成功');
  await env.LETTERS.put('admin:booted', '1'); // 跳过首次补建扫描，只测常规列表/导出读取
  // 统计 admin:meta 读取次数
  const origGet = env.LETTERS.get.bind(env.LETTERS);
  const metaReads = [];
  env.LETTERS.get = function (key, opts) {
    if (String(key).startsWith('admin:meta:')) metaReads.push(key);
    return origGet(key, opts);
  };
  const listRes = await call(env, '/admin/api/letters', { headers: adminHeaders(cookie) });
  const listData = await listRes.json();
  await eq(metaReads.length, 0, '新索引列表不应逐条读取 admin:meta');
  const row1 = listData.items.find(x => x.id === id1);
  ok(row1 && row1.adminNote === '重点备注内容', '列表应直接展示索引里的后台备注');
  ok(listData.items.some(x => x.id === l2.data.id), '列表应包含全部信件');
  const beforeExport = metaReads.length;
  const expRes = await call(env, '/admin/api/export?format=json', { headers: adminHeaders(cookie) });
  await eq(expRes.status, 200, '导出应成功');
  const expJson = await expRes.json();
  await eq(metaReads.length, beforeExport, '新索引导出不应逐条读取 admin:meta');
  const expRow = (expJson.items || []).find(x => x.id === id1);
  ok(expRow && expRow.adminNote === '重点备注内容', '导出应直接使用索引里的后台备注');
  env.LETTERS.get = origGet;
  // 旧索引缺 n 字段时回退读 admin:meta，展示不丢备注
  const idxList = await env.LETTERS.list({ prefix: 'admin:idx:' });
  const idx1 = idxList.keys.find(k => k.metadata && k.metadata.i === id1);
  const oldMeta = { ...idx1.metadata };
  delete oldMeta.n; delete oldMeta.fa; delete oldMeta.ua;
  await env.LETTERS.put(idx1.name, '', { metadata: oldMeta });
  const fallbackReads = [];
  env.LETTERS.get = function (key, opts) {
    if (String(key).startsWith('admin:meta:')) fallbackReads.push(key);
    return origGet(key, opts);
  };
  const oldList = await (await call(env, '/admin/api/letters', { headers: adminHeaders(cookie) })).json();
  env.LETTERS.get = origGet;
  ok(fallbackReads.length >= 1, '旧索引缺字段时应回退读取 admin:meta');
  ok((oldList.items.find(x => x.id === id1) || {}).adminNote === '重点备注内容', '旧索引回退后列表备注仍准确');
  // metadata 预算：超长备注被截断且总大小不超过 1024
  const fitted = fitIndexMeta({ id: 'abcdefgh', createdAt: 1700000000, expiresAt: 1700086400, maxViews: null,
    locked: false, theme: 'leaves', customTheme: false, to: '收', from: '寄', snippet: '摘', viewCount: 0,
    risk: 'none', adminNote: '备'.repeat(900), flaggedAt: null, updatedAt: null,
    lastAccessAt: null, reviewedAt: null });
  ok(new TextEncoder().encode(JSON.stringify(fitted)).length <= 1024, '超长备注的索引 metadata 应不超过 1024 字节');
  ok(typeof fitted.n === 'string' && fitted.n.length > 0, '超长备注应被截断保留而非直接丢失');

  // A4：多管理员角色
  const envR = await adminEnv();
  const envAdminLogin = await loginAdmin(envR);
  const adminCookie = envAdminLogin.cookie;
  // 创建 moderator / viewer
  const mkMod = await call(envR, '/admin/api/admins', {
    method: 'POST', headers: adminHeaders(adminCookie),
    body: { username: 'mod1', password: 'mod-pass-12345', role: 'moderator' },
  });
  await eq(mkMod.status, 200, '管理员应能创建 moderator 账号');
  const mkView = await call(envR, '/admin/api/admins', {
    method: 'POST', headers: adminHeaders(adminCookie),
    body: { username: 'view1', password: 'view-pass-12345', role: 'viewer' },
  });
  await eq(mkView.status, 200, '管理员应能创建 viewer 账号');
  // 文档不存在/角色非法/密码过短
  await eq((await call(envR, '/admin/api/admins', { method: 'POST', headers: adminHeaders(adminCookie), body: { username: 'Bad Name!', password: '12345678', role: 'admin' } })).status, 400, '非法用户名应 400');
  await eq((await call(envR, '/admin/api/admins', { method: 'POST', headers: adminHeaders(adminCookie), body: { username: 'bob', password: '12345678', role: 'owner' } })).status, 400, '非法角色应 400');
  await eq((await call(envR, '/admin/api/admins', { method: 'POST', headers: adminHeaders(adminCookie), body: { username: 'bob', password: 'short', role: 'admin' } })).status, 400, '过短密码应 400');
  // 账号密码登录
  const modLogin = await call(envR, '/admin/api/login', { method: 'POST', body: { username: 'mod1', password: 'mod-pass-12345' } });
  const modLoginData = await modLogin.json();
  const modCookie = (modLogin.headers.get('set-cookie') || '').split(';')[0];
  await eq(modLogin.status, 200, 'moderator 应能登录');
  ok(modLoginData.role === 'moderator' && modLoginData.user === 'mod1', '登录响应应返回用户与角色');
  const viewLogin = await call(envR, '/admin/api/login', { method: 'POST', body: { username: 'view1', password: 'view-pass-12345' } });
  const viewCookie = (viewLogin.headers.get('set-cookie') || '').split(';')[0];
  await eq(viewLogin.status, 200, 'viewer 应能登录');
  const wrongLogin = await call(envR, '/admin/api/login', { method: 'POST', body: { username: 'mod1', password: 'wrong-password' } });
  await eq(wrongLogin.status, 401, '多管理员密码错误应 401');
  const unknownLogin = await call(envR, '/admin/api/login', { method: 'POST', body: { username: 'nobody', password: 'whatever-12345' } });
  await eq(unknownLogin.status, 401, '不存在的管理员应 401 而非 503');
  // 创建信件用于越权测试
  const l3 = await create(envR, { to: '测', from: '试', m: '越权测试信件。' });
  const id3 = l3.data.id;
  // viewer：只读允许，写操作 403
  const viewStats = await call(envR, '/admin/api/stats', { headers: adminHeaders(viewCookie) });
  await eq(viewStats.status, 200, 'viewer 应能查看统计');
  const viewDetail = await call(envR, '/admin/api/letters/' + id3, { headers: adminHeaders(viewCookie) });
  await eq(viewDetail.status, 403, 'viewer 不应读取信件正文与详情');
  const viewPhoto = await call(envR, '/admin/api/letters/' + id3 + '/photo', { headers: adminHeaders(viewCookie) });
  await eq(viewPhoto.status, 403, 'viewer 不应读取信件照片');
  for (const [method, path, body] of [
    ['POST', '/admin/api/letters/' + id3 + '/flag', { risk: 'high' }],
    ['POST', '/admin/api/letters/' + id3 + '/note', { note: '越权' }],
    ['POST', '/admin/api/letters/' + id3 + '/review', {}],
    ['POST', '/admin/api/letters/' + id3 + '/revoke', {}],
    ['POST', '/admin/api/letters/' + id3 + '/purge', {}],
    ['GET', '/admin/api/export?format=json', undefined],
    ['POST', '/admin/api/batch', { ids: [id3], action: 'flag:high' }],
    ['POST', '/admin/api/admins', { username: 'x1', password: 'abcdefgh', role: 'admin' }],
  ]) {
    const r = await call(envR, path, { method, headers: adminHeaders(viewCookie), body });
    await eq(r.status, 403, `viewer ${method} ${path} 应 403`);
  }
  // moderator：flag/note/review 允许；revoke/export/batch/admins 403
  await eq((await call(envR, '/admin/api/letters/' + id3 + '/flag', { method: 'POST', headers: adminHeaders(modCookie), body: { risk: 'medium' } })).status, 200, 'moderator 应能标记风险');
  await eq((await call(envR, '/admin/api/letters/' + id3 + '/note', { method: 'POST', headers: adminHeaders(modCookie), body: { note: '审核备注' } })).status, 200, 'moderator 应能添加备注');
  await eq((await call(envR, '/admin/api/letters/' + id3 + '/review', { method: 'POST', headers: adminHeaders(modCookie), body: {} })).status, 200, 'moderator 应能标记审核');
  for (const [method, path, body] of [
    ['POST', '/admin/api/letters/' + id3 + '/revoke', {}],
    ['POST', '/admin/api/letters/' + id3 + '/purge', {}],
    ['GET', '/admin/api/export?format=json', undefined],
    ['POST', '/admin/api/batch', { ids: [id3], action: 'flag:high' }],
    ['GET', '/admin/api/admins', undefined],
    ['POST', '/admin/api/backfill', {}],
  ]) {
    const r = await call(envR, path, { method, headers: adminHeaders(modCookie), body });
    await eq(r.status, 403, `moderator ${method} ${path} 应 403`);
  }
  // 审计记录操作人
  let actorFound = false;
  for (const [k, v] of envR.LETTERS.map) {
    if (!k.startsWith('audit:')) continue;
    try { const rec = JSON.parse(v.value); if (rec.action === 'letter_flagged' && rec.admin === 'mod1') actorFound = true; } catch { /* ignore */ }
  }
  ok(actorFound, '审计日志应记录操作人 mod1');
  // 管理员列表与删除；删除后旧会话立即失效
  const adminsRes = await call(envR, '/admin/api/admins', { headers: adminHeaders(adminCookie) });
  const adminsData = await adminsRes.json();
  ok(adminsData.items.some(x => x.user === 'mod1' && x.role === 'moderator'), '管理员列表应包含 mod1');
  ok(!JSON.stringify(adminsData).includes('pbkdf2'), '管理员列表不应返回密码哈希');
  const delRes = await call(envR, '/admin/api/admins/mod1', { method: 'DELETE', headers: adminHeaders(adminCookie) });
  await eq(delRes.status, 200, '管理员应能删除 KV 账号');
  const afterDel = await call(envR, '/admin/api/stats', { headers: adminHeaders(modCookie) });
  await eq(afterDel.status, 401, '删除账号后旧会话应立即失效');
  // KV admin 不能删除自己
  const mkAdmin2 = await call(envR, '/admin/api/admins', { method: 'POST', headers: adminHeaders(adminCookie), body: { username: 'root2', password: 'root2-pass-123', role: 'admin' } });
  await eq(mkAdmin2.status, 200, '应能创建第二个 admin');
  const rootLogin = await call(envR, '/admin/api/login', { method: 'POST', body: { username: 'root2', password: 'root2-pass-123' } });
  const rootCookie = (rootLogin.headers.get('set-cookie') || '').split(';')[0];
  const delSelf = await call(envR, '/admin/api/admins/root2', { method: 'DELETE', headers: adminHeaders(rootCookie) });
  await eq(delSelf.status, 400, 'KV 管理员不能删除自己');
  // 修改角色立即生效（无需重新登录）
  const roleChange = await call(envR, '/admin/api/admins', { method: 'POST', headers: adminHeaders(adminCookie), body: { username: 'root2', password: '', role: 'viewer' } });
  await eq(roleChange.status, 200, '应能只改角色不重置密码');
  const rootAfter = await call(envR, '/admin/api/letters/' + id3 + '/flag', { method: 'POST', headers: adminHeaders(rootCookie), body: { risk: 'low' } });
  await eq(rootAfter.status, 403, '角色降为 viewer 后旧会话应立刻受限');
  // 会话接口返回角色
  const sess = await (await call(envR, '/admin/api/session', { headers: adminHeaders(adminCookie) })).json();
  ok(sess.user === 'admin' && sess.role === 'admin' && sess.roleName, '会话接口应返回用户与角色');
  // 后台页面包含管理员管理入口与登录用户名输入
  const loginHtml = await (await call(envR, '/admin')).text();
  ok(loginHtml.includes('id="user"') && loginHtml.includes('username'), '登录页应包含用户名输入');
  const pageHtml = await (await call(envR, '/admin', { headers: adminHeaders(adminCookie) })).text();
  ok(pageHtml.includes('adminsPanel') && pageHtml.includes('id="whoami"') && pageHtml.includes('data-role'),
    '后台页面应包含角色显示与管理员账号管理面板');

  // 第十六轮：sitemap / 二维码 / 回一封 / 照片调整 / i18n 模块
  const sm = await call(env, '/sitemap.xml');
  await eq(sm.status, 200, '/sitemap.xml 应 200');
  ok(/application\/xml/.test(sm.headers.get('content-type') || ''), '/sitemap.xml 应返回 XML 类型');
  await eq((await call(env, '/sitemap.xml', { method: 'POST' })).status, 405, '/sitemap.xml 只允许 GET/HEAD');
  const htmlSrc = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const frontSrc = readFrontSrc();
  ok(htmlSrc.includes('id="qrBtn"') && htmlSrc.includes('id="shareQr"') && htmlSrc.includes('id="replyBtn"') &&
    htmlSrc.includes('id="photoTools"') && htmlSrc.includes('id="photoRotateL"') && htmlSrc.includes('id="photoFocus"'),
    '首页应包含二维码、回一封与照片调整控件');
  ok(frontSrc.includes('makeQrSvg') && frontSrc.includes('renderPhotoFromSource') && frontSrc.includes('replyTo') &&
    frontSrc.includes("import('./tree.js?v=90')") && frontSrc.includes("from './i18n.js"),
    '前端模块应接入二维码/照片调整/i18n 与按需加载');
  ok(swSrc.includes("'./js/qr.js?v=90'") && swSrc.includes("'./js/i18n.js?v=90'") && swSrc.includes("'./js/turnstile.js?v=90'"),
    'SW 预缓存应包含拆分后的新模块');
  const robotsSrc = readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8');
  ok(robotsSrc.includes('Sitemap: https://caducous.indevs.in/sitemap.xml'), 'robots.txt 应声明 sitemap');
  const sitemapSrc = readFileSync(new URL('../public/sitemap.xml', import.meta.url), 'utf8');
  ok(sitemapSrc.includes('<urlset') && sitemapSrc.includes('https://caducous.indevs.in/') && !sitemapSrc.includes('/s/'),
    'sitemap 只应包含公开页面，不应包含 /s/ 短链');

  // 第十七轮：照片编辑增强 / 分享信息层级 / 阅读反馈 / 载荷错误原因
  ok(!htmlSrc.includes('id="valueProp"') && !htmlSrc.includes('id="guideLine"') && !htmlSrc.includes('id="photoNote"') &&
    htmlSrc.includes('id="photoFocusX"') && htmlSrc.includes('id="photoZoom"') &&
    htmlSrc.includes('id="photoClear"') && htmlSrc.includes('id="photoReset"') &&
    htmlSrc.includes('id="expHint"') && htmlSrc.includes('id="viewsHint"') &&
    htmlSrc.includes('id="linkSummary"') && !htmlSrc.includes('id="readWait"') && htmlSrc.includes('id="flipHint"'),
    '首页应包含照片缩放/位置/清除/恢复、分享说明与摘要、翻面提示且无阅读等待动效');
  ok(frontSrc.includes('sniffImageKind') && frontSrc.includes('applyPhotoFile') &&
    frontSrc.includes('bindPhotoSlider') && frontSrc.includes("bindPhotoSlider('#photoZoom'") &&
    frontSrc.includes("addEventListener('drop'") && frontSrc.includes('shareSummaryText') &&
    frontSrc.includes('updateOptionHints') && frontSrc.includes('shareTextFor') &&
    frontSrc.includes("t('photo.decode_heic')") && frontSrc.includes("t('photo.decode_corrupt')") &&
    frontSrc.includes("t('gen.fail.too_large_photo')"), '前端应接入照片缩放/拖拽/错误细分/分享摘要与动态分享文案');
  ok(frontSrc.includes('placeFlipHint') && frontSrc.includes("--flip-top") &&
    frontSrc.includes("cardBox.getBoundingClientRect()"),
    '翻面按钮应按悬挂卡片的实际下沿定位（不能落在卡片中间被纸面挡住）');
  const i18nSrc = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  ok(i18nSrc.includes("'app.title'") && i18nSrc.includes("'photo.read_failed'") &&
    i18nSrc.includes("'share.summary.locked'") && i18nSrc.includes("'read.flip_hint'") &&
    !i18nSrc.includes("'home.value'"), 'i18n 字典缺少本轮新增文案键（且首页极简后不应再有 home.value）');
  const cssSrc = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  ok(cssSrc.includes('.photo-sliders') && cssSrc.includes('.opt-hint') && cssSrc.includes('.link-summary') &&
    !cssSrc.includes('.read-wait') && cssSrc.includes('.flip-hint') && cssSrc.includes('.read-dock .read-note{order:-1}'),
    '样式应包含照片滑杆、分享说明/摘要、翻面提示且无阅读等待动效适配');
  // 载荷超限返回结构化原因，前端可据此给出更具体的修改建议
  const hugePayload = await call(env, '/api/letters', {
    method: 'POST', body: { payload: 'x'.repeat(400001), enc: 0, expires: '30d', theme: 'leaves' },
  });
  await eq(hugePayload.status, 413, '超长 payload 应 413');
  const hugeJson = await hugePayload.json();
  ok(hugeJson.error === 'too_large' && hugeJson.reason === 'payload', 'payload 超限应带 reason=payload');
  // 照片被拒绝时带 reason=photo（错误码保持 bad_payload 兼容旧前端）
  const photoBad = await create(env, { p: 'data:image/png;base64,AAAA' });
  await eq(photoBad.res.status, 400, '无效照片应 400');
  const photoBadJson = await photoBad.res.json();
  ok(photoBadJson.error === 'bad_payload' && photoBadJson.reason === 'photo', '无效照片应带 reason=photo');
}

/* ---------- 第十八轮：安全加固与体验兜底 ---------- */
async function testRound18Hardening() {
  const workerSrc = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const htmlSrc = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const cssSrc = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const tsSrc = readFileSync(new URL('../public/js/turnstile.js', import.meta.url), 'utf8');
  const frontSrc = readFrontSrc();

  // 1) 后台会话密钥必须独立配置，缺失时 fail-closed 503，不再回退密码哈希
  const envNoSecret = makeEnv({ RATE_LIMIT: '500', ADMIN_PASSWORD_HASH: await pbkdf2Hash(ADMIN_PASS) });
  const noSecLogin = await loginAdmin(envNoSecret);
  await eq(noSecLogin.res.status, 503, '缺少 ADMIN_SESSION_SECRET 时应 503');
  await eq(noSecLogin.data && noSecLogin.data.error, 'admin_unconfigured', '缺少会话密钥应返回 admin_unconfigured');
  ok(![...envNoSecret.LETTERS.map.keys()].some(k => k.startsWith('audit:')), '缺少会话密钥时不应写入登录审计');
  envNoSecret.ADMIN_SESSION_SECRET = 'round18-session-secret';
  await eq((await loginAdmin(envNoSecret)).res.status, 200, '补齐独立会话密钥后可登录');

  const kvAdmins = makeEnv({ RATE_LIMIT: '500' });
  await kvAdmins.LETTERS.put('admins:alice', JSON.stringify({
    u: 'alice', role: 'admin', hash: await pbkdf2Hash('alice-pass-12345'),
  }));
  const kvLoginNoSec = await call(kvAdmins, '/admin/api/login', {
    method: 'POST', body: { username: 'alice', password: 'alice-pass-12345' },
  });
  await eq(kvLoginNoSec.status, 503, '纯 KV 多管理员缺会话密钥时应 503');
  await eq((await kvLoginNoSec.json()).error, 'admin_unconfigured', '纯 KV 多管理员缺密钥错误码');

  // 2) 预览环境 GET 后台接口无副作用（不写快照、不重试清理、不写导出审计/冷却）
  const envPv = await adminEnv();
  const madePv = await create(envPv);
  const idPv = madePv.data.id;
  await envPv.LETTERS.put('admin:booted', '1');
  await envPv.LETTERS.delete('admin:health:snapshot');
  await envPv.LETTERS.put('admin:purgeq:' + idPv, JSON.stringify({
    id: idPv, keys: ['letter:' + idPv], scan: false, do: false, at: Math.floor(Date.now() / 1000),
  }));
  const prodBase = 'https://caducous.indevs.in';
  const pvBase = 'https://pr-18-preview.example.workers.dev';
  const lgPv = await callAt(prodBase, envPv, '/admin/api/login', { method: 'POST', body: { password: ADMIN_PASS } });
  const pvCookie = (lgPv.headers.get('set-cookie') || '').split(';')[0];
  const pvStats = await callAt(pvBase, envPv, '/admin/api/stats', { headers: { cookie: pvCookie } });
  await eq(pvStats.status, 200, '预览只读 GET 统计应 200');
  const pvStatsBody = await pvStats.json();
  await eq(pvStatsBody.pendingPurges, 1, '预览只读统计应只读显示待清理队列积压而不重试');
  await eq(pvStatsBody.purgeRetried, 0, '预览只读统计不应重试清理队列');
  ok(!!(await envPv.LETTERS.get('letter:' + idPv)), '预览只读统计不得重试清理删除信件');
  ok(!!(await envPv.LETTERS.get('admin:purgeq:' + idPv)), '预览只读统计不得消费待清理队列');
  ok(!(await envPv.LETTERS.get('admin:health:snapshot')), '预览只读统计不得写入健康快照');
  const auditBefore = [...envPv.LETTERS.map.keys()].filter(k => k.startsWith('audit:')).length;
  const pvExport = await callAt(pvBase, envPv, '/admin/api/export?format=json', { headers: { cookie: pvCookie } });
  await eq(pvExport.status, 200, '预览只读导出应 200');
  const auditAfterPv = [...envPv.LETTERS.map.keys()].filter(k => k.startsWith('audit:')).length;
  await eq(auditAfterPv, auditBefore, '预览只读导出不应写审计');
  ok(![...envPv.LETTERS.map.keys()].some(k => k.startsWith('admin:cd:')), '预览只读导出不应写导出冷却键');
  const prodStats = await callAt(prodBase, envPv, '/admin/api/stats', { headers: { cookie: pvCookie } });
  await eq(prodStats.status, 200, '生产统计应 200');
  ok(!(await envPv.LETTERS.get('letter:' + idPv)), '生产统计应重试待清理队列');
  ok(!(await envPv.LETTERS.get('admin:purgeq:' + idPv)), '生产统计应清掉已重试的队列项');
  ok(!!(await envPv.LETTERS.get('admin:health:snapshot')), '生产统计应写健康快照');

  // 3) 后台写接口 Origin / Sec-Fetch-Site 校验
  const envOr = await adminEnv();
  const madeOr = await create(envOr);
  const { cookie: orCookie } = await loginAdmin(envOr);
  const badOrigin = await call(envOr, '/admin/api/letters/' + madeOr.data.id + '/flag', {
    method: 'POST', headers: { ...adminHeaders(orCookie), origin: 'https://evil.example' }, body: { risk: 'high' },
  });
  await eq(badOrigin.status, 403, '跨站 Origin 的后台写接口应 403');
  await eq((await badOrigin.json()).error, 'bad_origin', '跨站 Origin 错误码');
  const crossSite = await call(envOr, '/admin/api/letters/' + madeOr.data.id + '/flag', {
    method: 'POST', headers: { ...adminHeaders(orCookie), 'sec-fetch-site': 'cross-site' }, body: { risk: 'high' },
  });
  await eq(crossSite.status, 403, 'Sec-Fetch-Site cross-site 应 403');
  const goodOrigin = await call(envOr, '/admin/api/letters/' + madeOr.data.id + '/flag', {
    method: 'POST', headers: { ...adminHeaders(orCookie), origin: BASE, 'sec-fetch-site': 'same-origin' }, body: { risk: 'medium' },
  });
  await eq(goodOrigin.status, 200, '同源 Origin 的后台写接口应放行');
  const loginBadOrigin = await call(envOr, '/admin/api/login', {
    method: 'POST', headers: { origin: 'https://evil.example' }, body: { password: ADMIN_PASS },
  });
  await eq(loginBadOrigin.status, 403, '跨站 Origin 登录请求应 403');

  // 4) DO 异常 fail-closed：创建/打开/登录都 503，不再退回 KV 近似
  const brokenNs = { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('do down'); } }) };
  const envDoFail = await adminEnv({ COUNTERS: brokenNs });
  const createFail = await create(envDoFail);
  await eq(createFail.res.status, 503, 'DO 异常时创建应 503 失败关闭');
  await eq(createFail.data && createFail.data.error, 'internal', 'DO 异常创建错误码');
  const envOpen = await adminEnv();
  const oneView = await create(envOpen, {}, { maxViews: 1 });
  await eq(oneView.res.status, 200, '限次信创建应成功');
  envOpen.COUNTERS = brokenNs;
  const openFail = await call(envOpen, '/api/letters/' + oneView.data.id);
  await eq(openFail.status, 503, 'DO 异常时限次信交付应 503');
  await eq((await openFail.json()).error, 'internal', 'DO 异常打开错误码');
  const doLogin = await loginAdmin(envDoFail);
  await eq(doLogin.res.status, 503, 'DO 异常时登录限流应 503 失败关闭');
  await eq(doLogin.data && doLogin.data.error, 'internal', 'DO 异常登录错误码');

  // 5) 登录限流走 DO 原子计数 + 审计去重 + 成功清零
  const envRate = await adminEnv({ COUNTERS: new FakeCounters() });
  const ip = { 'cf-connecting-ip': '203.0.113.66' };
  const rs = [];
  for (let i = 0; i < 6; i++) rs.push(await loginAdmin(envRate, 'bad-' + i, ip));
  for (let i = 0; i < 5; i++) await eq(rs[i].res.status, 401, `DO 路径第 ${i + 1} 次错密码应 401`);
  await eq(rs[5].res.status, 429, 'DO 路径第 6 次应 429');
  await eq((await loginAdmin(envRate, 'bad-again', ip)).res.status, 429, '锁定期内继续尝试仍 429');
  const failedAudits = [...envRate.LETTERS.map.entries()]
    .filter(([k]) => k.startsWith('audit:'))
    .map(([, v]) => { try { return JSON.parse(v.value); } catch { return null; } })
    .filter(x => x && x.action === 'admin_login_failed');
  await eq(failedAudits.length, 3, 'DO 路径登录失败审计仅首次/达阈值/首次锁定各一条');
  const ip2 = { 'cf-connecting-ip': '203.0.113.67' };
  await eq((await loginAdmin(envRate, 'wrong', ip2)).res.status, 401, '新 IP 首次错密码 401');
  await eq((await loginAdmin(envRate, ADMIN_PASS, ip2)).res.status, 200, '新 IP 正确密码应 200');
  for (let i = 0; i < 4; i++) {
    await eq((await loginAdmin(envRate, 'wrong' + i, ip2)).res.status, 401, `成功登录清零后第 ${i + 1} 次错密码仍应 401`);
  }

  // 5b) 监控只读令牌：只放行 /admin/api/health，不授予其他后台接口
  const envMon = await adminEnv({ MONITOR_TOKEN: 'round18-monitor-token-123456' });
  const monOk = await call(envMon, '/admin/api/health', { headers: { authorization: 'Bearer round18-monitor-token-123456' } });
  await eq(monOk.status, 200, '只读监控令牌应可读取健康接口');
  const monHead = await call(envMon, '/admin/api/health', { headers: { 'x-monitor-token': 'round18-monitor-token-123456' } });
  await eq(monHead.status, 200, 'x-monitor-token 头也应支持');
  const monBad = await call(envMon, '/admin/api/health', { headers: { authorization: 'Bearer wrong-token' } });
  await eq(monBad.status, 401, '错误监控令牌应 401');
  const monOther = await call(envMon, '/admin/api/stats', { headers: { authorization: 'Bearer round18-monitor-token-123456' } });
  await eq(monOther.status, 401, '监控令牌不得访问统计等其它后台接口');
  const envShortToken = await adminEnv({ MONITOR_TOKEN: 'too-short' });
  await eq((await call(envShortToken, '/admin/api/health', { headers: { authorization: 'Bearer too-short' } })).status, 401, '过短监控令牌不启用');
  await eq((await call(envMon, '/admin/api/health')).status, 401, '无令牌仍要求管理员会话');

  // 6) scheduled 定时清理待清理队列
  const envSched = await adminEnv();
  const madeSched = await create(envSched);
  const idSched = madeSched.data.id;
  await envSched.LETTERS.put('admin:purgeq:' + idSched, JSON.stringify({
    id: idSched, keys: ['letter:' + idSched], scan: false, do: false, at: Math.floor(Date.now() / 1000),
  }));
  await worker.scheduled({}, envSched, ctx);
  await flushCtx();
  ok(!(await envSched.LETTERS.get('letter:' + idSched)), 'scheduled 应重试并清理待清理键');
  ok(!(await envSched.LETTERS.get('admin:purgeq:' + idSched)), 'scheduled 应删除已完成的队列项');

  // 7) 公开路由顶层异常兜底：页面 500 纯文本、接口 500 JSON
  const envBoom = makeEnv();
  envBoom.ASSETS.fetch = async () => { throw new Error('asset exploded'); };
  const pageBoom = await call(envBoom, '/privacy');
  await eq(pageBoom.status, 500, '公开页面未预期异常应 500');
  ok(/text\/plain/.test(pageBoom.headers.get('content-type') || ''), '页面异常响应应为纯文本');
  const apiBoomEnv = makeEnv();
  apiBoomEnv.LETTERS.getWithMetadata = async () => { throw new Error('kv exploded'); };
  const apiBoom = await call(apiBoomEnv, '/api/letters/abcdefgh');
  await eq(apiBoom.status, 500, '公开接口未预期异常应 500');
  ok(/application\/json/.test(apiBoom.headers.get('content-type') || ''), '接口异常响应应为 JSON');
  await eq((await apiBoom.json()).error, 'internal', '接口异常错误码 internal');

  // 8) 代码层面自检：前端兜底/引导/样式、SW 与部署配置
  ok(!htmlSrc.includes('id="guideLine"') && htmlSrc.includes('id="flipLabel"') &&
    htmlSrc.includes('id="breakBtn" type="button" hidden') && !htmlSrc.includes('跳过动画') &&
    htmlSrc.includes('id="shareClose"') && htmlSrc.includes('id="reopenShare"') &&
    htmlSrc.includes('id="qrSave"') && htmlSrc.includes('id="expTitle"') && htmlSrc.includes('id="viewsTitle"') &&
    htmlSrc.includes('id="manageBox"'),
    '首页应包含引导、分享关闭/重开、二维码保存与分组标题，且无跳过动画按钮');
  ok(cssSrc.includes('.dock.gone{opacity:0;transform:translateY(18px);pointer-events:none;visibility:hidden}') &&
    cssSrc.includes('@supports (-webkit-touch-callout: none)') && cssSrc.includes('zoom:.75') &&
    cssSrc.includes('pointer:coarse') && cssSrc.includes('.pill.danger') && cssSrc.includes('.share-close'),
    '样式应包含隐形控件不可聚焦、iOS 防缩放、触控热区与危险色');
  ok(frontSrc.includes("t('gen.fail.turnstile_config')") && frontSrc.includes("t('share.summary.revoked')") &&
    frontSrc.includes("state.revoked") && frontSrc.includes('function confirmAgain') &&
    frontSrc.includes("t('reply.draft_kept'") && !frontSrc.includes('readWait') &&
    frontSrc.includes('window.XMLSerializer'), '前端应包含状态兜底、撤回闭锁、再写确认、回一封提示且无等待提示');
  ok(tsSrc.includes("from './i18n.js?v=90'") && tsSrc.includes('configFailed'),
    'Turnstile 模块应带版本号 import 并区分配置失败');
  ok(swSrc.includes('MARKER') && !/cache:\s*['"]reload['"]/.test(swSrc) &&
    swSrc.includes("'./js/i18n.js?v=90'") && swSrc.includes('shuxin-v75'),
    'SW 应去重预缓存、按完成标记保留旧缓存且模块 import 带版本号');
  ok(workerSrc.includes('admin_unconfigured') && workerSrc.includes('dummyAdminVerify') &&
    workerSrc.includes('bad_origin') && workerSrc.includes('async scheduled') &&
    workerSrc.includes('public.internal') && workerSrc.includes('monitorTokenAllowed'),
    '后端应包含独立会话密钥、防枚举、Origin 校验、定时清理、监控令牌与顶层兜底');
  const wranglerSrc = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  ok(wranglerSrc.includes('crons = ["23 * * * *"]'), 'wrangler.toml 应配置定时清理触发器');
  const monSrc = readFileSync(new URL('./monitor.mjs', import.meta.url), 'utf8');
  ok(monSrc.includes('MONITOR_TOKEN') && !/process\.env\.ADMIN_PASSWORD\b/.test(monSrc),
    '监控脚本应优先使用只读令牌且不再回退真管理员密码');
  const backupSrc = readFileSync(new URL('./backup.mjs', import.meta.url), 'utf8');
  const backupWf = readFileSync(new URL('../.github/workflows/backup.yml', import.meta.url), 'utf8');
  ok(backupSrc.includes('async function archive') && backupWf.includes('BACKUP_ARCHIVE_KV_NAMESPACE_ID') &&
    backupWf.includes('retention-days: 90'),
    '备份应保留 90 天并支持写入隔离 KV 的加密异地归档');
  const fontPath = new URL('../public/fonts/fusion-pixel-12-hans.woff2', import.meta.url);
  const fontSize = (await import('node:fs')).statSync(fontPath).size;
  ok(fontSize > 30000 && fontSize <= 300 * 1024, `字体应精简到 300KB 内（当前 ${Math.round(fontSize / 1024)}KB）`);
}

/* ---------- 第十九轮：第十八轮复查回归修复（静态断言） ---------- */
async function testRound19Regressions() {
  const htmlSrc = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const cssSrc = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const treeSrc = readFileSync(new URL('../public/js/tree.js', import.meta.url), 'utf8');
  const privacySrc = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  const frontSrc = readFrontSrc();

  // 1) iOS 防缩放：fitText 按 zoom 反推实际字号，内联不再写死 12px 盖掉 CSS 的 16px
  ok(frontSrc.includes('getComputedStyle(letter).zoom') && frontSrc.includes('size * scale') &&
    !frontSrc.includes("letter.style.fontSize = '12px'"),
    'fitText 应按 zoom 反推字号（iOS 实际 16→12px），不能内联写死 12px');
  // 2) 字体与 QR vendor 带版本号，老用户能拿到子集字体/新 vendor
  ok(htmlSrc.includes('/fonts/fusion-pixel-12-hans.woff2?v=90') &&
    cssSrc.includes('fonts/fusion-pixel-12-hans.woff2?v=90') &&
    swSrc.includes("'./fonts/fusion-pixel-12-hans.woff2?v=90'") &&
    privacySrc.includes('/fonts/fusion-pixel-12-hans.woff2?v=90') &&
    frontSrc.includes("'./js/vendor/qrcode.js?v=90'"),
    '字体（preload/CSS/SW/隐私页）与 QR vendor 应统一带 ?v=90');
  // 3) 树停帧后 resize 补绘
  ok(/if \(this\.scene && this\.mode === 'tree'\) \{[^}]*this\.paintOnce\(\);/.test(treeSrc) &&
    !treeSrc.includes('if (this.reduce) this.paintOnce();\n    }\n    for (const m of this.motes)'),
    'tree resize 在 tree 模式应无条件 paintOnce，不能只在 reduce 时补绘');
  // 4) 撤回后管理链接终态 + 新链接恢复
  ok(frontSrc.includes('mbtn.disabled = true; delete mbtn.dataset.url;') &&
    frontSrc.includes('if (manageBox) manageBox.hidden = true;') &&
    frontSrc.includes('mbtn.disabled = false; // 上一封撤回时禁用过'),
    '撤回应禁用管理按钮/清 dataset.url/隐藏 manageBox，新链接应恢复按钮');
  // 5) SW 离线跨缓存兜底
  ok(swSrc.includes('async function matchFallback(req)') && swSrc.includes('ignoreSearch: true') &&
    (swSrc.match(/matchFallback\(/g) || []).length >= 4,
    'SW cacheFirst/networkFirst 离线应跨旧版缓存兜底（matchFallback）');
  // 6) 再长一次 catch
  ok(frontSrc.includes("reportClientError('regrow_failed')") &&
    /growReader\(\)\.catch\(\(\) => \{[^}]*showGone\('internal'\)/.test(frontSrc) &&
    !frontSrc.includes('setTimeout(growReader, 120)'),
    '再长一次失败应 catch 后走 showGone(internal)，不能裸 setTimeout(growReader)');
  // 7) 首页极简：顶部说明/步骤条/照片提示已移除（元素与样式都不应残留）
  ok(!htmlSrc.includes('id="valueProp"') && !htmlSrc.includes('id="guideLine"') &&
    !htmlSrc.includes('id="photoNote"') && !cssSrc.includes('.value-prop') &&
    !cssSrc.includes('.guide-line') && !cssSrc.includes('.photo-note'),
    '首页极简后 valueProp/guideLine/photoNote 元素与样式应全部移除');
  // 8) 第二十轮自查补丁：预览只读积压显示、后台角色行操作与错误细分、隐私口径同步
  const workerSrc20 = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const adminSrc20 = readFileSync(new URL('./admin-page.js', import.meta.url), 'utf8');
  ok(workerSrc20.includes('预览只读环境只统计积压条数') && workerSrc20.includes("prefix: 'admin:purgeq:', limit: 100"),
    '预览只读统计应只读统计待清理队列积压而不重试');
  ok(adminSrc20.includes("rowView.classList.add('mod-only')") &&
    adminSrc20.includes("rowFlag.classList.add('mod-only')") &&
    adminSrc20.includes("rowNote.classList.add('mod-only')") &&
    adminSrc20.includes("rowRevoke.classList.add('admin-only')") &&
    adminSrc20.includes('admin_unconfigured') && adminSrc20.includes('bad_origin'),
    '后台应按角色隐藏行内操作并细分登录/来源错误提示');
  ok(privacySrc.includes('不能读取信件详情') && privacySrc.includes('GPG（AES-256）') &&
    privacySrc.includes('备份副本') && privacySrc.includes('90 天') && privacySrc.includes('180 天') &&
    !/密码|密文|加密|解密/.test(privacySrc),
    '隐私说明应写明只读角色看不到详情/正文/照片及备份保留期限，且不得含密码类旧文案');
}


/* ---------- 第二十轮：信的漫游空间 ---------- */
async function testRound20Roam() {
  const env = makeEnv();
  const roam = await call(env, '/roam');
  await eq(roam.status, 200, '/roam 应可访问');
  await eq(roam.headers.get('content-type'), 'text/html; charset=utf-8', '/roam 返回 HTML');
  ok((roam.headers.get('content-security-policy') || '').includes("default-src 'self'"), '/roam 带 CSP');
  await eq((await call(env, '/roam', { method: 'POST' })).status, 405, '/roam POST 应 405');

  const htmlSrc = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  ok(htmlSrc.includes('href="/roam"') && htmlSrc.includes('漫游空间') &&
    htmlSrc.indexOf('漫游空间') < htmlSrc.indexOf('id="aboutBtn"'),
    '首页右上角「怎么玩」旁应有漫游空间入口');
  ok(htmlSrc.includes('id="aboutBtn" aria-label="怎么玩"') &&
    !htmlSrc.includes('<span class="about-label">怎么玩</span>'),
    '怎么玩入口应只留图标并保留 aria-label');
  const styleSrc = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  ok(styleSrc.includes('top:calc(max(10px,env(safe-area-inset-top)) + 30px)') &&
    styleSrc.includes('.wordmark-quote{max-width:none}') &&
    styleSrc.includes('bottom:max(3px,env(safe-area-inset-bottom))'),
    '右上角图标应下移让出一言宽度，隐私说明应下移避开主题色块');

  const roamHtml = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  ok(roamHtml.includes('信的漫游空间') && roamHtml.includes('种下自己的树') &&
    roamHtml.includes('id="letterDialog"') && roamHtml.includes('/js/roam.js?v=90'),
    '漫游空间页应含标题/种树入口/信件弹窗/脚本');
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(roamSrc.includes("from './tree.js?v=90'") && roamSrc.includes('TREE_PALETTES') &&
    roamSrc.includes('drawLeaf') && roamSrc.includes('/api/roam/letters') &&
    roamSrc.includes('SAMPLE_LETTERS'),
    '漫游空间应复用 tree.js 叶片绘制、留接口对接点并带示例信件兜底');
  const treeSrc = readFileSync(new URL('../public/js/tree.js', import.meta.url), 'utf8');
  ok(treeSrc.includes('export const TREE_PALETTES') && treeSrc.includes('export function drawLeaf'),
    'tree.js 应导出调色板与叶形绘制供漫游空间复用');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  ok(!swSrc.includes("'./roam.html'") && !swSrc.includes("'./js/roam.js?v=90'") &&
    swSrc.includes("'./index.html'"),
    'SW 预缓存只留首页必需，漫游走运行时缓存');
  const wxVerify = readFileSync(
    new URL('../public/b1d1b85bc11ee0d7b671a80eceddb691.txt', import.meta.url), 'utf8');
  ok(wxVerify.trim() === '4d237860619c3693c59932817ce3b046f79fe727',
    '微信域名验证文件内容应准确');
}


/* ---------- 第二十一轮：漫游空间种树公开信 ---------- */
async function testRound21RoamPlant() {
  const env = makeEnv();
  const post = (body, headers) => call(env, '/api/roam/letters', { method: 'POST', body, headers });

  // 空列表
  let res = await call(env, '/api/roam/letters');
  await eq(res.status, 200, '公开信列表应 200');
  let data = await res.json();
  ok(Array.isArray(data.letters) && data.letters.length === 0, '初始公开信列表为空');

  // 未确认公开告知不收
  res = await post({ to: '路过的你', from: '阿树', body: '你好，路上见。', theme: 'leaves' });
  await eq(res.status, 400, '未勾选公开确认应 400');
  await eq((await res.json()).error, 'public_ack_required', '未确认错误码');

  // 校验：空正文/超长/坏主题/超长署名
  await eq((await post({ body: '  ', publicAck: true })).status, 400, '空正文应 400');
  await eq((await post({ body: '字'.repeat(301), publicAck: true })).status, 400, '正文超长应 400');
  await eq((await post({ body: 'hi', theme: 'rainbow', publicAck: true })).status, 400, '坏主题应 400');
  await eq((await post({ body: 'hi', from: '名'.repeat(15), publicAck: true })).status, 400, '署名超长应 400');

  // 敏感词/外链/手机号拦截
  for (const bad of ['加微信聊聊', '看 https://example.com 好东西', '打我电话13800138000', '刷单赚钱来']) {
    const r = await post({ body: bad, publicAck: true });
    await eq(r.status, 422, `引流/违规内容应 422：${bad}`);
  }

  // 正常种一棵
  res = await post({ to: '路过的你', from: '阿树', body: '愿你走的每条路，都有人惦记。', theme: 'maple', publicAck: true });
  await eq(res.status, 200, '种树应 200');
  data = await res.json();
  ok(data.ok && data.letter && data.letter.id && data.url === '/roam?planted=' + data.letter.id,
    '种树返回信件与定位链接');
  const plantedId = data.letter.id;

  // 列表能读到，且不含 IP/UA 等隐私字段
  res = await call(env, '/api/roam/letters');
  data = await res.json();
  await eq(data.letters.length, 1, '列表应有刚种的公开信');
  ok(data.letters[0].id === plantedId && data.letters[0].body.includes('有人惦记') &&
    data.letters[0].theme === 'maple' && data.letters[0].createdAt > 0,
    '列表字段完整');
  ok(!JSON.stringify(data).match(/ipHash|userAgent|cf-connecting/i), '公开列表不泄露 IP/UA');

  // KV 里只存公开字段
  const storedKeys = [...env.LETTERS.map.keys()].filter(k => k.startsWith('roam:'));
  await eq(storedKeys.length, 1, 'KV 应有一条 roam: 记录');
  const stored = JSON.parse(env.LETTERS.map.get(storedKeys[0]).value);
  ok(Object.keys(stored).sort().join(',') === 'body,createdAt,deleteHash,from,id,theme,to',
    'KV 只存公开字段+删除凭证哈希，不存 IP/UA');
  ok(env.LETTERS.map.get(storedKeys[0]).expirationTtl === 180 * 86400,
    '公开信应带 180 天 TTL');

  // 限频：每小时 5 棵（已种 1，再种 4 成功，第 6 棵 429）
  for (let i = 0; i < 4; i++) {
    await eq((await post({ body: '第' + i + '棵小树', publicAck: true })).status, 200, '限频内种树应 200');
  }
  res = await post({ body: '又一棵', publicAck: true });
  await eq(res.status, 429, '超限应 429');
  ok(res.headers.get('retry-after'), '429 带 retry-after');

  // 方法限制
  await eq((await call(env, '/api/roam/letters', { method: 'DELETE' })).status, 405, '公开信接口 DELETE 应 405');
  await eq((await call(env, '/roam/write', { method: 'POST' })).status, 405, '写信页 POST 应 405');
  res = await call(env, '/roam/write');
  await eq(res.status, 200, '/roam/write 应可访问');

  // 管理员可删：未登录 401，登录后列表+删除，删后公开列表消失
  await eq((await call(env, '/admin/api/roam/letters')).status, 401, '未登录看公开信后台应 401');
  const aenv = await adminEnv();
  const seeded = await call(aenv, '/api/roam/letters', {
    method: 'POST', body: { body: '待删的公开信', publicAck: true },
  });
  const seedId = (await seeded.json()).letter.id;
  const { cookie } = await loginAdmin(aenv);
  res = await call(aenv, '/admin/api/roam/letters', { headers: adminHeaders(cookie) });
  await eq(res.status, 200, '管理员公开信列表应 200');
  ok((await res.json()).letters.some(l => l.id === seedId), '后台列表含该公开信');
  res = await call(aenv, '/admin/api/roam/letters/' + seedId, {
    method: 'DELETE', headers: adminHeaders(cookie),
  });
  await eq(res.status, 200, '管理员删除公开信应 200');
  data = await (await call(aenv, '/api/roam/letters')).json();
  ok(!data.letters.some(l => l.id === seedId), '删后公开列表不再出现');
  await eq((await call(aenv, '/admin/api/roam/letters/' + seedId, {
    method: 'DELETE', headers: adminHeaders(cookie),
  })).status, 404, '重复删除应 404');

  // 前端：独立写信页强告知、漫游页入口改跳写信页、合并展示与定位
  const writeHtml = readFileSync(new URL('../public/roam-write.html', import.meta.url), 'utf8');
  ok(writeHtml.includes('这封信是公开的') && writeHtml.includes('每个点进来的人都能') &&
    writeHtml.includes('没有密码') && writeHtml.includes('id="ackInput"') &&
    writeHtml.includes('公开种下这棵树') && writeHtml.includes('/js/roam-write.js?v=90'),
    '写信页应醒目告知公开可见并要求勾选确认');
  const writeSrc = readFileSync(new URL('../public/js/roam-write.js', import.meta.url), 'utf8');
  ok(writeSrc.includes('publicAck: true') && writeSrc.includes('/api/roam/letters') &&
    writeSrc.includes('turnstile'), '写信脚本应带公开确认提交并支持 Turnstile');
  const roamHtml = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  ok((roamHtml.match(/href="\/roam\/write"/g) || []).length >= 2,
    '漫游页种树入口应跳独立写信页（顶栏+弹窗）');
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(roamSrc.includes('SAMPLE_LETTERS') && roamSrc.includes('planted') &&
    roamSrc.includes('userLetters'), '漫游页应合并站长寄语与公开信并定位新树');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  ok(!swSrc.includes("'./roam-write.html'") && !swSrc.includes("'./js/roam-write.js?v=90'"),
    'SW 预缓存不含写信页（运行时缓存）');
  const privacySrc = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  ok(privacySrc.includes('漫游空间公开信') && privacySrc.includes('提交即公开'),
    '隐私说明应写明漫游空间公开信口径');

  // 监管后台信件列表应能切换到漫游公开信并删除
  const adminSrc = readFileSync(new URL('./admin-page.js', import.meta.url), 'utf8');
  ok(adminSrc.includes('id="kindRoam"') && adminSrc.includes('漫游公开信') &&
    adminSrc.includes("api('/admin/api/roam/letters?'") &&
    adminSrc.includes("method: 'DELETE'") && adminSrc.includes('漫游公开'),
    '后台信件列表应有漫游公开信切换、列表加载与删除');
  ok(adminSrc.includes('roam_delete'), '后台审计应能筛选漫游公开信删除');
}

/* ---------- 第二十二轮：自查清单（审核/自删/TTL/上限/SEO/404/性能/a11y） ---------- */
async function testRound22AuditChecklist() {
  const env = makeEnv();
  const post = (body, headers) => call(env, '/api/roam/letters', { method: 'POST', body, headers });

  // 1 敏感词归一化：拆字/加符号/谐音/夹空格域名/分隔手机号都挡
  for (const bad of ['加 微 信 聊', '加-微-信', 'ｖ信联系我', '赌 博 来', '看 example 。 com',
    '电话 138 0013 8000', '刷 单 赚 钱', '稳赚不赔跟我投']) {
    await eq((await post({ body: bad, publicAck: true })).status, 422,
      `归一化敏感词应 422：${bad}`);
  }
  // 正常信不误伤
  let res = await post({ body: '微信里没说出口的话，种在这里。', publicAck: true });
  await eq(res.status, 200, '正常提及微信不应误伤');
  let data = await res.json();
  const ownId = data.letter.id;
  ok(typeof data.deleteToken === 'string' && data.deleteToken.length >= 16,
    '种树应返回一次性自助删除凭证');
  ok(!JSON.stringify(data.letter).includes('deleteHash'), '响应信件不含删除哈希');

  // 2 自助删除：错凭证 403，对凭证删掉，重复删 404
  await eq((await call(env, `/api/roam/letters/${ownId}/delete`,
    { method: 'POST', body: { deleteToken: 'wrong-token' } })).status, 403, '错删除凭证应 403');
  res = await post({ body: '第二棵，留着被举报。', publicAck: true });
  const repId = (await res.json()).letter.id;

  // 1 举报：计数、同 IP 去重、后台可见举报数、公开列表不暴露
  res = await call(env, `/api/roam/letters/${repId}/report`, { method: 'POST', body: {} });
  await eq(res.status, 200, '举报应 200');
  await eq((await res.json()).reports, 1, '举报计数 1');
  res = await call(env, `/api/roam/letters/${repId}/report`, { method: 'POST', body: {} });
  ok((await res.json()).already === true, '同 IP 重复举报去重');
  data = await (await call(env, '/api/roam/letters')).json();
  ok(!JSON.stringify(data).includes('reports'), '公开列表不暴露举报数');
  await eq((await call(env, '/api/roam/letters/nope123/report',
    { method: 'POST', body: {} })).status, 404, '举报不存在的信应 404');

  const aenv = await adminEnv();
  await call(aenv, '/api/roam/letters', { method: 'POST', body: { body: '后台看举报', publicAck: true } });
  const aList = await (await call(aenv, '/api/roam/letters')).json();
  const aId = aList.letters[0].id;
  await call(aenv, `/api/roam/letters/${aId}/report`, { method: 'POST', body: {} });
  const { cookie } = await loginAdmin(aenv);
  data = await (await call(aenv, '/admin/api/roam/letters', { headers: adminHeaders(cookie) })).json();
  ok(data.letters.some(l => l.id === aId && l.reports === 1), '后台列表应带举报数');
  const adminSrc = readFileSync(new URL('./admin-page.js', import.meta.url), 'utf8');
  ok(adminSrc.includes("badge('举报 ' + it.reports, 'report')"), '后台应标记举报徽章');

  // 自删成功
  const ownToken = (await (await post({ body: '种错了要删', publicAck: true })).json());
  res = await call(env, `/api/roam/letters/${ownToken.letter.id}/delete`,
    { method: 'POST', body: { deleteToken: ownToken.deleteToken } });
  await eq(res.status, 200, '凭凭证自删应 200');
  data = await (await call(env, '/api/roam/letters')).json();
  ok(!data.letters.some(l => l.id === ownToken.letter.id), '自删后列表消失');

  // 4 全局日上限（env 覆盖为已用满的场景：上限 1 且已有信）
  const genv = makeEnv({ ROAM_GLOBAL_DAILY_LIMIT: '1' });
  await eq((await call(genv, '/api/roam/letters',
    { method: 'POST', body: { body: '第一棵', publicAck: true } })).status, 200, '全局上限内可种');
  res = await call(genv, '/api/roam/letters',
    { method: 'POST', body: { body: '第二棵', publicAck: true }, headers: { 'cf-connecting-ip': '203.0.113.9' } });
  await eq(res.status, 429, '换 IP 超全局日上限应 429');
  await eq((await res.json()).error, 'global_rate_limited', '全局上限错误码');

  // 3 TTL 告知文案
  const writeHtml = readFileSync(new URL('../public/roam-write.html', import.meta.url), 'utf8');
  ok(writeHtml.includes('180 天') && writeHtml.includes('到期自动清理'), '写信页应告知 180 天保留');

  // 5/6 OG/canonical/noindex/sitemap/robots
  const roamHtml = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  ok(roamHtml.includes('property="og:title"') && roamHtml.includes('twitter:card') &&
    roamHtml.includes('rel="canonical" href="https://caducous.indevs.in/roam"'), '/roam 应有 OG/Twitter/canonical');
  ok(writeHtml.includes('property="og:title"') && writeHtml.includes('name="robots" content="noindex"') &&
    writeHtml.includes('rel="canonical"'), '/roam/write 应有 OG/canonical/noindex');
  const sitemap = readFileSync(new URL('../public/sitemap.xml', import.meta.url), 'utf8');
  ok(sitemap.includes('https://caducous.indevs.in/roam'), 'sitemap 应含 /roam');
  const robots = readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8');
  ok(robots.includes('Disallow: /roam/write'), 'robots 应禁 /roam/write');

  // 7 品牌化 404
  const nfHtml = readFileSync(new URL('../public/404.html', import.meta.url), 'utf8');
  ok(nfHtml.includes('这条路走不通') && nfHtml.includes('href="/"') && nfHtml.includes('href="/roam"'),
    '404 页应有回首页/漫游入口');
  const nfEnv = makeEnv({
    ASSETS: {
      async fetch(req) {
        const u = new URL(typeof req === 'string' ? req : (req.url || String(req)));
        if (u.pathname === '/404.html') return new Response(nfHtml, { headers: { 'content-type': 'text/html' } });
        return new Response('', { status: 404 });
      },
    },
  });
  res = await call(nfEnv, '/nonexist-page');
  await eq(res.status, 404, '不存在页面应 404');
  ok((await res.text()).includes('这条路走不通'), '404 应返回品牌页而非空响应');

  // 8 SW 预缓存瘦身 + 10 og.png <60KB
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const precache = swSrc.slice(swSrc.indexOf('PRECACHE'), swSrc.indexOf('];', swSrc.indexOf('PRECACHE')));
  ok(!precache.includes('roam'), 'SW 预缓存不应含漫游资源');
  const { statSync } = await import('node:fs');
  ok(statSync(new URL('../public/og.png', import.meta.url)).size < 140 * 1024, 'og.png 应小于 140KB（压缩版二进制待推送渠道）');

  // 9 rAF 暂停/降帧 + 11 列表/翻信 + 16 失败提示（前端源码断言）
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(roamSrc.includes('visibilitychange') && roamSrc.includes('cancelAnimationFrame') &&
    roamSrc.includes('静止降帧'), '漫游应后台暂停+静止降帧');
  ok(roamSrc.includes('buildLetterList') && !roamSrc.includes('letterPrev') &&
    !roamHtml.includes('上一封'), '漫游应有信件列表且无上一封/下一封');
  ok(roamSrc.includes('sprites.clear()') && roamSrc.includes('spriteSeedBase') &&
    !roamSrc.includes('rng(20261226)'), '漫游回前台应重建精灵图且每次打开随机');
  ok(roamSrc.includes('retryLetters') && roamSrc.includes('roam.note.failed'),
    '漫游接口失败应有提示与重试');
  ok(roamSrc.includes('/report') && roamSrc.includes('/delete') &&
    roamSrc.includes('shuxin-roam-own'), '漫游弹窗应有举报与自删');
  ok(roamHtml.includes('id="letterList"') && roamHtml.includes('id="letterReport"') &&
    roamHtml.includes('id="letterDelete"'), '漫游页应含列表/举报/自删元素');

  // 12 写信页 aria + 16 错误区分
  ok(writeHtml.includes('role="alert"') && writeHtml.includes('aria-live="assertive"'),
    '写信页错误应 role=alert/aria-live');
  const writeSrc = readFileSync(new URL('../public/js/roam-write.js', import.meta.url), 'utf8');
  ok(writeSrc.includes('global_rate_limited') && writeSrc.includes('retry-after') &&
    writeSrc.includes('shuxin-roam-own'), '写信应区分限频/全局上限并存删除凭证');

  // 13 i18n 漫游词条 zh+en
  const i18nSrc = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  ok(i18nSrc.includes("'roam.title'") && !i18nSrc.includes('The Roaming Letters') && !/^\s*en:\s*{/m.test(i18nSrc),
    'i18n 应保留漫游中文词条且不内置未接入的英文词条');

  // 14 PWA shortcuts
  const manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  ok(manifest.shortcuts.some(x => x.url === '/roam'), 'manifest 应有漫游空间快捷方式');

  // 17 首次气泡
  const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const bootSrc = readFileSync(new URL('../public/js/boot.js', import.meta.url), 'utf8');
  ok(indexHtml.includes('id="roamBubble"') && bootSrc.includes('shuxin-roam-bubble-seen'),
    '首页应有小芽首次气泡且只出现一次');
}


/* ---------- 第二十三轮：漫游加载占位/草稿/遥测/精灵分帧 ---------- */
async function testRound23RoamPolish() {
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(roamSrc.indexOf('buildWorld(SAMPLE_LETTERS)') < roamSrc.indexOf('await loadLetters()'),
    '漫游应先用站长寄语建场景再拉公开信');
  ok(roamSrc.includes("t('roam.loading')"), '漫游应显示加载提示');
  ok(roamSrc.includes("reportClientError('roam_load_failed')"), '公开信加载失败应上报遥测');
  ok(roamSrc.includes('buildOneSprite()') && roamSrc.includes('Math.floor(R() * 2)'),
    '树精灵应分帧生成且变体减为 2');
  const writeSrc = readFileSync(new URL('../public/js/roam-write.js', import.meta.url), 'utf8');
  ok(writeSrc.includes('shuxin-roam-draft') && writeSrc.includes('sessionStorage.removeItem(DRAFT_KEY)'),
    '漫游写信应 sessionStorage 存草稿、提交成功清除');
  ok(writeSrc.includes("reportClientError('roam_submit_failed')"), '种树失败应上报遥测');
  ok(!writeSrc.includes('reportClientError(bodyInput'), '遥测不带正文');
  const env = makeEnv();
  const res = await call(env, '/api/telemetry', { method: 'POST',
    body: { events: [{ code: 'roam_load_failed', n: 1 }, { code: 'roam_submit_failed', n: 1 }] } });
  await eq(res.status, 200, '遥测接口应接受漫游错误代码');
}

/* ---------- 第二十四轮：修复清单（Turnstile兜底/面板/照片/寄语/细节） ---------- */
async function testRound24FixList() {
  const rf = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  const html = rf('../public/index.html'), css = rf('../public/style.css'), appSrc = rf('../public/js/app.js');
  const tsSrc = rf('../public/js/turnstile.js'), roamSrc = rf('../public/js/roam.js'), bootSrc = rf('../public/js/boot.js');
  ok(html.includes('id="verifyFallbackBtn"') && html.includes('改用长链接') && tsSrc.includes('FALLBACK_AFTER = 14000') &&
    tsSrc.includes('startFallbackClock') && appSrc.includes('onFallback'), 'Turnstile 应有14秒倒计时与长链接兜底');
  ok(css.includes('background:rgba(252,252,248,.95)') && css.includes('.share::-webkit-scrollbar{display:none}'),
    '分享面板应不透明且无内部滚动条');
  ok(html.indexOf('id="photoTools"') > html.indexOf('id="dock"') && !/<div class="dock"[^>]*>[\s\S]*?id="photoTools"[\s\S]*?<div class="read-dock"/.test(html.slice(html.indexOf('id="dock"'), html.indexOf('id="photoTools"'))) &&
    css.includes('.photo-tools{width:min(92vw,360px)}'), '照片面板应移出 dock 且有正常宽度');
  ok(!appSrc.includes('hitokoto') && appSrc.includes('有些话当面说不出口'), '顶部应站长寄语本地轮播');
  ok(html.includes('点右上角小树芽，去漫游空间走走') && bootSrc.includes("addEventListener('input', dismiss)"), '气泡文案与写字消失');
  ok(html.includes('写好了，去撕开'), '按钮文案应过渡到撕开');
  ok(appSrc.includes('已截取前') && appSrc.includes('已截取') && !html.includes('Cloudflare KV'), '粘贴截断与帮助去术语');
  ok(appSrc.includes('只换封面照片不算未寄出') && appSrc.includes("addEventListener('hashchange'"), '只换封面不拦截与 hashchange');
  ok(roamSrc.includes('const pad = Math.max(14'), '漫游点树任意处扩大点击区');
}

/* ---------- 第二十五轮：漫游「我种过的树」/ 本地状态隐私说明 / 弱网打开提示 ---------- */
async function testRound25RoamMineAndPrivacy() {
  const env = makeEnv();
  const post = body => call(env, '/api/roam/letters', { method: 'POST', body: { ...body, publicAck: true } });
  const a = await (await post({ to: '小满', from: '阿树', body: '第一棵我种的树。', theme: 'maple' })).json();
  const b = await (await post({ to: '小夏', from: '阿树', body: '第二棵我种的树。', theme: 'snow' })).json();
  ok(a.ok && b.ok && a.letter.id && b.letter.id, '应能种下两棵公开树');
  ok(env.LETTERS.map.has('roamid:' + a.letter.id), '种树应写入 roamid 索引供本机凭证回查');

  // 按 ids 回查：只返回命中的公开字段，非法/未知 ID 跳过，缓存不共享
  const idsUrl = '/api/roam/letters?ids=' + [a.letter.id, b.letter.id, 'nope123', 'bad%3Cid'].join(',');
  let res = await call(env, idsUrl);
  await eq(res.status, 200, '按 ID 回查应 200');
  ok((res.headers.get('cache-control') || '').includes('no-store'), '按 ID 回查不应公共缓存');
  let data = await res.json();
  await eq(data.letters.length, 2, '应只返回命中的两棵树');
  ok(data.letters.some(x => x.id === a.letter.id && x.body === '第一棵我种的树。' && x.to === '小满' &&
    x.from === '阿树' && x.theme === 'maple'), '回查字段应完整');
  ok(data.letters.every(x => !('deleteHash' in x) && !('_deleteHash' in x) && !('_key' in x)),
    '回查不应泄露删除凭证哈希或内部 key');
  await eq((await (await call(env, '/api/roam/letters?ids=')).json()).letters.length, 0, 'ids 为空应返回空列表');

  // 自助删除同时清理 roamid 索引
  res = await call(env, '/api/roam/letters/' + a.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: a.deleteToken },
  });
  await eq(res.status, 200, '凭删除凭证自删应 200');
  ok(!env.LETTERS.map.has('roamid:' + a.letter.id), '自删应清理 roamid 索引');
  data = await (await call(env, '/api/roam/letters?ids=' + a.letter.id + ',' + b.letter.id)).json();
  ok(data.letters.length === 1 && data.letters[0].id === b.letter.id, '删除后按 ID 回查不再返回该树');

  // 管理员删除同样清理 roamid 索引
  const aenv = await adminEnv();
  const c = await (await call(aenv, '/api/roam/letters', {
    method: 'POST', body: { body: '后台要删的树', publicAck: true },
  })).json();
  ok(aenv.LETTERS.map.has('roamid:' + c.letter.id), '管理员环境也应写入 roamid 索引');
  const { cookie } = await loginAdmin(aenv);
  res = await call(aenv, '/admin/api/roam/letters/' + c.letter.id, {
    method: 'DELETE', headers: adminHeaders(cookie),
  });
  await eq(res.status, 200, '管理员删除公开信应 200');
  ok(!aenv.LETTERS.map.has('roamid:' + c.letter.id), '管理员删除应清理 roamid 索引');

  // 前端：我种过的树入口、弹窗、凭证上限与清理
  const roamHtml = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  const writeSrc = readFileSync(new URL('../public/js/roam-write.js', import.meta.url), 'utf8');
  ok(roamHtml.includes('id="mineBtn"') && roamHtml.includes('我种过的树') &&
    roamHtml.includes('id="mineDialog"') && roamHtml.includes('id="mineList"'),
    '漫游页应有「我种过的树」入口与弹窗');
  ok(roamSrc.includes('/api/roam/letters?ids=') && roamSrc.includes('OWN_LIMIT = 50') &&
    roamSrc.includes('saveOwn') && roamSrc.includes('清理') &&
    roamSrc.includes('localStorage.removeItem(OWN_KEY)'),
    '漫游脚本应按 IDs 回查本机凭证、限制数量并清理过期记录');
  ok(writeSrc.includes('delete own[data.letter.id]') && writeSrc.includes('keys.length > 50'),
    '漫游写信页保存删除凭证应去重并限制最近 50 棵');

  // 隐私说明补齐漫游页本地状态与上限
  const privacySrc = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  ok(privacySrc.includes('漫游页本地状态') && privacySrc.includes('shuxin-roam-own') &&
    privacySrc.includes('最近 50 棵') && privacySrc.includes('shuxin-roam-reported') &&
    privacySrc.includes('最多 100 条') && privacySrc.includes('shuxin-roam-bubble-seen') &&
    privacySrc.includes('漫游写信页也会用') && privacySrc.includes('公开确认勾选'),
    '隐私说明应披露漫游写信草稿与 localStorage 状态及数量上限');
  ok(privacySrc.includes('sessionStorage') && !/密码|密文|加密|解密/.test(privacySrc),
    '隐私说明新增文案不应出现旧密码类措辞');

  // 弱网打开提示：仅一行 aria-live 状态，延迟显示，不恢复旧等待动画
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  ok(html.includes('id="readOpening"') && html.includes('aria-live="polite"') &&
    html.includes('正在打开这封信') && !html.includes('id="readWait"'),
    '首页应有弱网一行 aria-live 打开提示且不恢复旧等待动画');
  ok(appSrc.includes('function armReadOpening') && appSrc.includes('hideReadOpening') &&
    appSrc.includes('600') && !appSrc.includes('readWait'),
    '前端应在延迟后显示弱网提示并在回包/出错时收起');
  ok(css.includes('.read-opening{') && !css.includes('.read-wait'), '样式应提供一行弱网提示且不含旧等待动画');
  ok(css.includes('.app[data-phase="writing"] .photo-tools{top:auto;bottom:'), '翻面写信时照片工具应移到底部，避免遮挡“写好了”按钮');
}

/* ---------- 第二十六轮：漫游凭证一致性 / DO 原子限流 / 单树分享 / 缓存与安全头 / i18n 白名单 ---------- */
async function testRound26RoamConsistencyAndHardening() {
  const roamPost = (env, body, ip = '203.0.113.5') => call(env, '/api/roam/letters', {
    method: 'POST',
    headers: { 'cf-connecting-ip': ip },
    body: { publicAck: true, to: '小满', from: '阿树', theme: 'maple', body: body || '路上的一棵小树。' },
  });

  // 1) 按 ids 回查：索引缺失时回退扫描并在命中后惰性补建 roamid
  const env = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const made = await (await roamPost(env)).json();
  const rid = made.letter.id;
  await eq(made.shareUrl, '/roam/l/' + rid, '种树响应应返回单树分享路径');
  ok(env.LETTERS.map.has('roamid:' + rid), '种树应写入 roamid 索引');
  await env.LETTERS.delete('roamid:' + rid);
  let res = await call(env, '/api/roam/letters?ids=' + rid + ',zzzz9999');
  let data = await res.json();
  ok(data.letters.length === 1 && data.letters[0].id === rid, '缺索引的历史树应能回退扫描命中');
  ok(Array.isArray(data.missing) && data.missing.includes('zzzz9999') && !data.missing.includes(rid),
    '扫描完成后仍未命中的 ID 应进 missing');
  ok(Array.isArray(data.pending) && data.pending.length === 0, '扫描正常完成时 pending 应为空');
  ok(env.LETTERS.map.has('roamid:' + rid), '回查命中后应惰性补建 roamid 索引');
  const idxTtl = env.LETTERS.map.get('roamid:' + rid).expirationTtl;
  ok(idxTtl > 0 && idxTtl <= 180 * 86400, '补建索引 TTL 应与公开信剩余寿命一致');
  ok((res.headers.get('x-frame-options') === 'DENY') && res.headers.get('referrer-policy') === 'no-referrer' &&
    (res.headers.get('permissions-policy') || '').includes('camera=()'), '/api/* 响应应带安全头');

  // 2) 超出扫描窗口时进 pending，不能误判为已删除
  const envWin = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const deep = await (await roamPost(envWin)).json();
  await envWin.LETTERS.delete('roamid:' + deep.letter.id);
  for (let i = 0; i < 610; i++) {
    await envWin.LETTERS.put('roam:000000000000' + String(i).padStart(3, '0') + ':cccccc', '');
  }
  data = await (await call(envWin, '/api/roam/letters?ids=' + deep.letter.id + ',zzzz9999')).json();
  ok(data.letters.length === 0 && Array.isArray(data.pending) && data.pending.includes(deep.letter.id) &&
    data.pending.includes('zzzz9999') && Array.isArray(data.missing) && data.missing.length === 0,
    '超出三页扫描窗口的 ID 应进 pending 而不是 missing');

  // 3) 举报时惰性补建缺失的 roamid 索引
  const envR = makeEnv();
  const rl = await (await roamPost(envR)).json();
  await envR.LETTERS.delete('roamid:' + rl.letter.id);
  res = await call(envR, '/api/roam/letters/' + rl.letter.id + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.20' },
  });
  await eq(res.status, 200, '举报公开信应 200');
  data = await res.json();
  ok(data.ok === true && data.reports === 1, '首次举报计数应为 1');
  ok(envR.LETTERS.map.has('roamid:' + rl.letter.id), '举报应惰性补建缺失的 roamid 索引');

  // 4) 未绑定 DO 的 KV 近似限流仍可用
  const envK = makeEnv({ ROAM_RATE_LIMIT: '2', ROAM_GLOBAL_DAILY_LIMIT: '5' });
  await eq((await roamPost(envK, '第一棵')).status, 200, 'KV 回退：同 IP 第 1 棵应成功');
  await eq((await roamPost(envK, '第二棵')).status, 200, 'KV 回退：同 IP 第 2 棵应成功');
  res = await roamPost(envK, '第三棵');
  await eq(res.status, 429, 'KV 回退：同 IP 超过每小时限额应 429');
  ok((await res.json()).error === 'rate_limited' && Number(res.headers.get('retry-after')) >= 1,
    'KV 回退：限流错误码与 retry-after');
  const envG = makeEnv({ ROAM_RATE_LIMIT: '5', ROAM_GLOBAL_DAILY_LIMIT: '2' });
  await eq((await roamPost(envG, 'A', '198.51.100.1')).status, 200, 'KV 回退：全站第 1 棵应成功');
  await eq((await roamPost(envG, 'B', '198.51.100.2')).status, 200, 'KV 回退：全站第 2 棵应成功');
  res = await roamPost(envG, 'C', '198.51.100.3');
  await eq(res.status, 429, 'KV 回退：全站日上限应 429');
  ok((await res.json()).error === 'global_rate_limited' && Number(res.headers.get('retry-after')) >= 1,
    'KV 回退：全站日上限错误码与 retry-after');

  // 5) 绑定 DO 后并发种树不超额，全站日配额失败时退回 IP 占位，DO 故障拒绝写入
  const fakeC = new FakeCounters();
  const envD = makeEnv({ COUNTERS: fakeC, ROAM_RATE_LIMIT: '2', ROAM_GLOBAL_DAILY_LIMIT: '4' });
  const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => roamPost(envD, '并发第' + i + '棵')));
  const okCount = burst.filter(r => r.status === 200).length;
  const limited = burst.filter(r => r.status === 429);
  ok(okCount === 2 && limited.length === 3, 'DO：同 IP 并发 5 次只应放行限额 2 次，实际 ' + okCount);
  ok(limited.every(r => Number(r.headers.get('retry-after')) >= 1), 'DO 限流应返回 retry-after');
  const mirror = [...envD.LETTERS.map.entries()].filter(([k]) => k.startsWith('rl:roam:') && !k.includes(':global:'))
    .map(([, v]) => v.value);
  ok(mirror.includes('2'), 'DO：限流 KV 镜像应记录已用数量');

  const fakeG = new FakeCounters();
  const envDG = makeEnv({ COUNTERS: fakeG, ROAM_RATE_LIMIT: '5', ROAM_GLOBAL_DAILY_LIMIT: '2' });
  await eq((await roamPost(envDG, 'A', '198.51.100.11')).status, 200, 'DO：全站第 1 棵应成功');
  await eq((await roamPost(envDG, 'B', '198.51.100.12')).status, 200, 'DO：全站第 2 棵应成功');
  res = await roamPost(envDG, 'C', '198.51.100.11');
  await eq(res.status, 429, 'DO：全站日上限应 429');
  ok((await res.json()).error === 'global_rate_limited' && Number(res.headers.get('retry-after')) >= 1,
    'DO：全站日上限错误码与 retry-after');
  const createRecs = [...fakeG.stores.entries()].filter(([k]) => k.startsWith('roam-create:'))
    .map(([, store]) => store.get('create')).filter(Boolean);
  ok(createRecs.reduce((n, r) => n + Number(r.n || 0), 0) === 2,
    'DO：全站配额失败后应退回该 IP 的占位，不白吃一次限额');

  const downCounters = {
    idFromName: n => n,
    get: () => ({ fetch: () => Promise.reject(new Error('do_down')) }),
  };
  const envFail = makeEnv({ COUNTERS: downCounters });
  res = await roamPost(envFail);
  await eq(res.status, 503, 'DO：计数服务故障时种树应 503');
  await eq((await res.json()).error, 'internal', 'DO：计数服务故障错误码');
  ok([...envFail.LETTERS.map.keys()].filter(k => k.startsWith('roam:')).length === 0,
    'DO：计数服务故障时不应写入公开信');

  // 6) DO 举报计数/去重/限频与 /purge
  const fakeR = new FakeCounters();
  const envDR = makeEnv({ COUNTERS: fakeR, ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const r1 = await (await roamPost(envDR, '举报测试一')).json();
  const r2 = await (await roamPost(envDR, '举报测试二')).json();
  const reportAt = (id, ip) => call(envDR, '/api/roam/letters/' + id + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': ip },
  });
  res = await reportAt(r1.letter.id, '198.51.100.30');
  await eq((await res.json()).reports, 1, 'DO 举报：首次计数 1');
  res = await reportAt(r1.letter.id, '198.51.100.30');
  ok((await res.json()).already === true, 'DO 举报：同 IP 24 小时内重复举报应去重');
  res = await reportAt(r1.letter.id, '198.51.100.31');
  await eq((await res.json()).reports, 2, 'DO 举报：不同 IP 应累加计数');
  const repMirror = JSON.parse(envDR.LETTERS.map.get('roamrep:' + r1.letter.id).value);
  ok(repMirror.count === 2 && repMirror.lastAt > 0, 'DO 举报：KV 镜像计数应同步');
  let lastStatus = 0;
  let lastBody = null;
  for (let i = 0; i < 11; i++) {
    res = await reportAt(r2.letter.id, '198.51.100.32');
    lastStatus = res.status;
    lastBody = await res.json();
    if (i < 10) await eq(res.status, 200, 'DO 举报限频：第 ' + (i + 1) + ' 次应 200');
  }
  await eq(lastStatus, 429, 'DO 举报限频：同 IP 第 11 次应 429');
  ok(lastBody.error === 'rate_limited', 'DO 举报限频错误码');

  const fc = new FakeCounters();
  const stub = fc.get(fc.idFromName('roam-rep:purge-test'));
  const doPost = (path, payload) => stub.fetch('https://counters.internal' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  }).then(r => r.json());
  await doPost('/report', { ipHash: 'h1', dedupe: 86400 });
  const dup = await doPost('/report', { ipHash: 'h1', dedupe: 86400 });
  ok(dup.already === true && dup.count === 1, 'DO /report：同 IP 去重');
  const another = await doPost('/report', { ipHash: 'h2', dedupe: 86400 });
  ok(another.already === false && another.count === 2, 'DO /report：不同 IP 累加');
  await doPost('/purge', {});
  const purged = await doPost('/report', { ipHash: 'h1', dedupe: 86400 });
  ok(purged.already === false && purged.count === 1, 'DO /purge 应清掉举报计数与去重状态');

  // 7) 单棵漫游树分享页：服务端注入 OG/标题/canonical + meta refresh，缺失返回 404
  const envS = makeEnv();
  const share = await (await roamPost(envS, '这是一棵用来分享的树，写给路过的人。')).json();
  const sid = share.letter.id;
  res = await call(envS, '/roam/l/' + sid);
  await eq(res.status, 200, '/roam/l/:id 应 200');
  const page = await res.text();
  ok(page.includes('<meta http-equiv="refresh" content="0; url=/roam?planted=' + sid + '&amp;from=share" />'),
    '分享页应带 meta refresh 回跳漫游空间（from=share 区分分享来源）');
  ok(page.includes('<title>写给小满的信 · 阿树 · 见信如树</title>') &&
    page.includes('property="og:title" content="写给小满的信 · 阿树 · 见信如树"') &&
    page.includes('name="twitter:title" content="写给小满的信 · 阿树 · 见信如树"'),
    '分享页应注入单棵树的标题');
  ok(page.includes('rel="canonical" href="https://shuxin.test/roam/l/' + sid + '"') &&
    page.includes('property="og:url" content="https://shuxin.test/roam/l/' + sid + '"'),
    '分享页 canonical/og:url 应指向单棵树路径');
  ok(page.includes('content="这是一棵用来分享的树'), '分享页描述应取自信件正文');
  const scc = res.headers.get('cache-control') || '';
  ok(scc.includes('s-maxage=3600') && scc.includes('stale-while-revalidate=86400'), '分享页应有较长边缘缓存');
  ok(res.headers.get('x-frame-options') === 'SAMEORIGIN' && res.headers.get('referrer-policy') === 'no-referrer',
    '分享页应带安全头');
  await envS.LETTERS.delete('roamid:' + sid);
  res = await call(envS, '/roam/l/' + sid);
  await eq(res.status, 200, '缺索引时分享页也应能通过扫描兜底打开');
  ok(envS.LETTERS.map.has('roamid:' + sid), '分享页命中后应惰性补建 roamid 索引');
  res = await call(envS, '/roam/l/zzzz999999');
  await eq(res.status, 404, '不存在的分享页应 404');
  await eq(res.headers.get('cache-control'), 'no-store', '分享页 404 不应缓存');

  // 8) 页面缓存头与静态资源长缓存规则
  for (const p of ['/roam', '/roam/write', '/privacy']) {
    res = await call(envS, p);
    const cc = res.headers.get('cache-control') || '';
    ok(res.status === 200 && cc.includes('max-age=300') && cc.includes('s-maxage=3600') &&
      cc.includes('stale-while-revalidate=86400'), p + ' 应带边缘缓存与重新验证头');
  }
  res = await call(envS, '/sitemap.xml');
  ok(res.status === 200 && (res.headers.get('cache-control') || '').includes('max-age=3600'),
    '/sitemap.xml 应缓存 1 小时');
  const headersSrc = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  ok(/\/roam\.css\n\s+Cache-Control: public, max-age=31536000, immutable/.test(headersSrc) &&
    /\/icon-\*\.png\n\s+Cache-Control: public, max-age=2592000/.test(headersSrc) &&
    /\/sitemap\.xml\n\s+Cache-Control: public, max-age=3600/.test(headersSrc) &&
    /\/roam\n\s+Cache-Control: public, max-age=300, s-maxage=3600, stale-while-revalidate=86400/.test(headersSrc) &&
    /\/privacy\n\s+Cache-Control: public, max-age=300, s-maxage=3600, stale-while-revalidate=86400/.test(headersSrc),
    '_headers 应补齐 roam.css/图标/sitemap 与 /roam、/privacy 缓存规则');

  // 9) 隐私说明补全漫游字段、索引、哈希、举报去重与 DO 说明（且不出现旧密码类措辞）
  const privacySrc = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  ok(privacySrc.includes('不可逆删除凭证哈希') && privacySrc.includes('roamid:&lt;id&gt;') &&
    privacySrc.includes('roamrep:&lt;id&gt;') && privacySrc.includes('roamrepip:…') &&
    privacySrc.includes('24 小时') && privacySrc.includes('36 小时') &&
    privacySrc.includes('回退 KV 近似计数') && privacySrc.includes('拒绝本次写入'),
    '隐私说明应补全漫游保存字段与保留期限');
  ok(privacySrc.includes('只清理服务端已确认过期或被删掉的记录') &&
    privacySrc.includes('网络出错、索引延迟或扫描未完成时会保留凭证供稍后重试'),
    '隐私说明应说明本机漫游凭证的清理条件');
  ok(!/密码|密文|加密|解密/.test(privacySrc), '隐私说明不应出现旧密码类措辞');

  // 10) 前端：回查失败保留凭证、仅 missing 清理、分享按钮与 300 字保留
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  const roamHtml = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  ok(roamSrc.includes('凭证还留着') && roamSrc.includes('Array.isArray(data.missing)') &&
    roamSrc.includes('Array.isArray(data.pending)') && roamSrc.includes('本机凭证已保留') &&
    roamSrc.includes('if (missing) {') &&
    roamSrc.indexOf('凭证还留着') < roamSrc.indexOf('if (missing) {'),
    '漫游脚本应在临时失败时保留凭证，只按 missing 清理');
  ok(roamSrc.includes("location.origin + '/roam/l/'") && roamSrc.includes('复制这棵树的链接') &&
    roamHtml.includes('id="letterShare"') && roamSrc.includes("shareBtn.hidden = !(l.public && l.id)"),
    '读信弹窗应支持复制单棵树的分享链接');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  ok(appSrc.includes('while (size > 9 && letter.scrollHeight > letter.clientHeight)'),
    'fitText 应搜到最小字号以保留 300 码点正文（含 emoji）');

  // 11) i18n：未被引用的键必须登记在白名单/动态前缀中，且白名单键仍在字典里
  const i18nSrc = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  const keys = [...i18nSrc.matchAll(/^\s{4}'([^']+)':/gm)].map(m => m[1]);
  ok(keys.length === new Set(keys).size && keys.length > 80, 'i18n 字典键不应重复且保持完整');
  let jsCode = '';
  for (const f of ['app.js', 'art.js', 'boot.js', 'boot-legacy.js', 'i18n.js', 'manage.js', 'qr.js', 'roam-write.js',
    'roam.js', 'telemetry.js', 'tree.js', 'turnstile.js', 'ui.js']) {
    if (f === 'i18n.js') continue;
    jsCode += readFileSync(new URL('../public/js/' + f, import.meta.url), 'utf8') + '\n';
  }
  const usedKeys = new Set([...jsCode.matchAll(/\bt\(\s*'([^']+)'/g)].map(m => m[1]));
  const stray = keys.filter(k => !usedKeys.has(k) &&
    !I18N_DYNAMIC_PREFIXES.some(p => k.startsWith(p)) && !I18N_ALLOWLIST.includes(k));
  ok(stray.length === 0, '存在未引用且未登记的 i18n 键：' + stray.join(', '));
  ok(I18N_ALLOWLIST.every(k => keys.includes(k)), 'i18n 白名单里的键应仍在字典中');

  // 12) 许可证：保留所有权利，且 package.json 与 README 口径一致
  const licSrc = readFileSync(new URL('../LICENSE', import.meta.url), 'utf8');
  ok(licSrc.includes('保留所有权利') && licSrc.includes('All rights reserved.') &&
    licSrc.includes('Copyright (c) 2026 caducou') && !licSrc.includes('MIT License') &&
    !licSrc.includes('Apache License'), 'LICENSE 应为保留所有权利声明而非开源许可');
  const pkgSrc = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  ok(pkgSrc.private === true && pkgSrc.license === 'UNLICENSED', 'package.json 应保持 private 且 license 为 UNLICENSED');
  const readmeSrc = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  ok(readmeSrc.includes('[LICENSE](LICENSE)') && readmeSrc.includes('保留所有权利') &&
    readmeSrc.includes('"license": "UNLICENSED"') && !readmeSrc.includes('待站长决定'),
    'README 应说明源码保留所有权利且不再写待定');
}

/* ---------- 第二十七轮：漫游索引优先/pending 语义/回填脚本/漫游列表口径 ---------- */
async function testRound27RoamIndexFirstAndPending() {
  const roamPost = (env, body) => call(env, '/api/roam/letters', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '198.51.100.40' },
    body: { publicAck: true, to: '小满', from: '阿树', theme: 'maple', body: body || '索引优先测试树。' },
  });
  const fillerKey = i => 'roam:' + String(i + 1).padStart(13, '0') + ':pad' + String(i).padStart(4, '0');
  const putFillers = async (env, n) => {
    for (let i = 0; i < n; i++) await env.LETTERS.put(fillerKey(i), '');
  };
  const clearFillers = async (env, n) => {
    for (let i = 0; i < n; i++) await env.LETTERS.delete(fillerKey(i));
  };

  // 1) 有 roamid 索引时，即使记录被挤出三页扫描窗口，删除仍走索引成功
  const env = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const a = await (await roamPost(env, '窗口外的第一棵')).json();
  const aKey = env.LETTERS.map.get('roamid:' + a.letter.id).value;
  await putFillers(env, 620);
  let res = await call(env, '/api/roam/letters/' + a.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: a.deleteToken },
  });
  await eq(res.status, 200, '索引存在时窗口外的树应能删除');
  ok(!env.LETTERS.map.has(aKey) && !env.LETTERS.map.has('roamid:' + a.letter.id),
    '删除后主记录与索引都应清理');

  // 2) 索引缺失 + 超出三页扫描窗口：删除/举报/分享页/回查都应是 pending（503），不能误判 404
  const b = await (await roamPost(env, '窗口外的第二棵')).json();
  const bKey = env.LETTERS.map.get('roamid:' + b.letter.id).value;
  await env.LETTERS.delete('roamid:' + b.letter.id);
  res = await call(env, '/api/roam/letters/' + b.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: b.deleteToken },
  });
  await eq(res.status, 503, '索引缺失且窗口外删除应 503 pending');
  ok((await res.json()).error === 'pending' && Number(res.headers.get('retry-after')) >= 1,
    '删除 pending 错误码与 retry-after');
  ok(env.LETTERS.map.has(bKey), 'pending 时不能删除主记录');
  res = await call(env, '/api/roam/letters/' + b.letter.id + '/report', { method: 'POST' });
  await eq(res.status, 503, '索引缺失且窗口外举报应 503 pending');
  await eq((await res.json()).error, 'pending', '举报 pending 错误码');
  res = await call(env, '/roam/l/' + b.letter.id);
  await eq(res.status, 503, '索引缺失且窗口外分享页应 503');
  ok(res.headers.get('cache-control') === 'no-store' && Number(res.headers.get('retry-after')) >= 1,
    '分享页 503 应 no-store 且带 retry-after');
  let data = await (await call(env, '/api/roam/letters?ids=' + b.letter.id)).json();
  ok(data.pending.includes(b.letter.id) && data.missing.length === 0,
    '回查窗口外的树应进 pending 而不是 missing');
  await clearFillers(env, 620);
  res = await call(env, '/api/roam/letters/' + b.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: b.deleteToken },
  });
  await eq(res.status, 200, '清掉占位键回到窗口内后重试删除应成功');
  ok(!env.LETTERS.map.has(bKey), '重试成功后主记录应删除');

  // 3) 索引缺失但仍在窗口内：举报命中后应惰性补建索引
  const c = await (await roamPost(env, '窗口内缺索引')).json();
  const cKey = env.LETTERS.map.get('roamid:' + c.letter.id).value;
  await env.LETTERS.delete('roamid:' + c.letter.id);
  res = await call(env, '/api/roam/letters/' + c.letter.id + '/report', { method: 'POST' });
  await eq(res.status, 200, '索引缺失但窗口内的树举报应成功');
  const cIdx = env.LETTERS.map.get('roamid:' + c.letter.id);
  ok(cIdx && cIdx.value === cKey, '举报命中后应补建 roamid 索引');
  res = await call(env, '/roam/l/' + c.letter.id);
  await eq(res.status, 200, '索引存在后分享页应 200');

  // 4) 索引指向已失效记录（过期/被删）：删除返回 404 并顺手清理索引
  const d = await (await roamPost(env, '索引悬空')).json();
  const dKey = env.LETTERS.map.get('roamid:' + d.letter.id).value;
  await env.LETTERS.delete(dKey);
  res = await call(env, '/api/roam/letters/' + d.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: d.deleteToken },
  });
  await eq(res.status, 404, '主记录不存在时应确认 404');
  ok(!env.LETTERS.map.has('roamid:' + d.letter.id), '悬空索引应被清理');

  // 5) KV 读抖动：先 503 pending 保留凭证，恢复后重试删除成功
  const e = await (await roamPost(env, 'KV 抖动')).json();
  const eKey = env.LETTERS.map.get('roamid:' + e.letter.id).value;
  const origGet = env.LETTERS.get.bind(env.LETTERS);
  const origList = env.LETTERS.list.bind(env.LETTERS);
  env.LETTERS.get = async (k, o) => {
    if (String(k).startsWith('roamid:')) throw new Error('kv down');
    return origGet(k, o);
  };
  env.LETTERS.list = async () => { throw new Error('kv down'); };
  res = await call(env, '/api/roam/letters/' + e.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: e.deleteToken },
  });
  await eq(res.status, 503, 'KV 读失败时应 503 pending 而不是 404');
  ok(env.LETTERS.map.has(eKey), 'KV 读失败时不能删主记录');
  env.LETTERS.get = origGet;
  env.LETTERS.list = origList;
  res = await call(env, '/api/roam/letters/' + e.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: e.deleteToken },
  });
  await eq(res.status, 200, 'KV 恢复后重试删除应成功');
  ok(!env.LETTERS.map.has(eKey), '重试后主记录应删除');

  // 6) 错误凭证仍 403，且不删记录
  const f = await (await roamPost(env, '错误凭证')).json();
  res = await call(env, '/api/roam/letters/' + f.letter.id + '/delete', {
    method: 'POST', body: { deleteToken: 'wrong-token' },
  });
  await eq(res.status, 403, '错误删除凭证应 403');
  ok(env.LETTERS.map.has('roamid:' + f.letter.id), '403 时记录应保留');

  // 7) 源码与前端约定：索引优先查找、pending 处理、回填脚本、列表口径文案
  const w27 = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  ok(w27.includes('async function findRoamLetter') && w27.includes('staleIndex') &&
    w27.includes("roam.delete_pending") && w27.includes("roam.report_pending") &&
    !w27.includes('const letters = await listRoamLetters(env, 500);'),
    'Worker 应统一走 findRoamLetter，删除/举报不得再扫 500 条');
  ok(w27.includes("found.pending ? 503 : 404"), '分享页应把 pending 映射为 503');
  const fill = readFileSync(new URL('./backfill-roam-index.mjs', import.meta.url), 'utf8');
  ok(fill.includes('--dry-run') && fill.includes('roamid:') && fill.includes('bulk/get') &&
    fill.includes('expiration_ttl'), '回填脚本缺少 dry-run/索引写入/批量读取实现');
  const pkg27 = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  ok(pkg27.scripts && pkg27.scripts['backfill:roam'] === 'node worker/backfill-roam-index.mjs',
    'package.json 应注册 backfill:roam 脚本');
  const rj27 = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(rj27.includes('res.status === 503') && rj27.includes('本机凭证已保留') &&
    rj27.includes('只有服务端确认主记录不存在才清本机凭证'),
    '前端删除遇到 503 应保留本机凭证并提示稍后重试');
  const rh27 = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  ok(rh27.includes('只展示最近 60 封') && rh27.includes('id="browseBtn"'),
    '漫游页应写明路上只展示最近 60 封，并提供「路边的信」浏览入口');
  const rd27 = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const pagesWf27 = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
  const pagesHtml27 = readFileSync(new URL('../.github/pages/index.html', import.meta.url), 'utf8');
  ok(rd27.includes('[docs/OPERATIONS.md](docs/OPERATIONS.md)') && rd27.includes('[SECURITY.md](SECURITY.md)') &&
    rd27.includes('暂不接受 Pull Request') && rd27.includes('GitHub Pages') && rd27.includes('跳转页') &&
    rd27.includes('E2E 不写死用例数量') &&
    pagesWf27.includes('actions/deploy-pages') && pagesWf27.includes('.github/pages/index.html') &&
    pagesHtml27.includes('https://caducous.indevs.in/') && pagesHtml27.includes('noindex'),
    'README 应拆分运维手册、补充安全/贡献说明与 GitHub Pages 跳转页说明');
  ok(existsSync(new URL('../docs/OPERATIONS.md', import.meta.url)) &&
    readFileSync(new URL('../docs/OPERATIONS.md', import.meta.url), 'utf8').includes('backfill:roam') &&
    readFileSync(new URL('../docs/OPERATIONS.md', import.meta.url), 'utf8').includes('pages.yml') &&
    existsSync(new URL('../SECURITY.md', import.meta.url)) &&
    readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8').includes('Report a vulnerability'),
    'docs/OPERATIONS.md 或 SECURITY.md 缺失');
}

async function testRound28ReviewFollowups() {
  const read28 = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  const w28 = read28('./index.js');
  const app28 = read28('../public/js/app.js');
  const readme28 = read28('../README.md');

  // 1) 编辑端长正文溢出改为纸面内滚动并提示，不再回滚清空输入
  ok(app28.includes("letter.classList.toggle('is-scroll', over)") &&
    app28.includes('内容较长，可以在纸面上下滑动查看') &&
    !app28.includes('这张纸写满了'), '长正文溢出应改为编辑态滚动提示，不再回滚输入');

  // 2) 自助删除与后台删除后清理对应举报计数 DO 状态
  const fc = new FakeCounters();
  const env = makeEnv({ COUNTERS: fc, ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const made = await (await call(env, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.60' },
    body: { publicAck: true, body: '删除要清举报对象。' },
  })).json();
  const rid = made.letter.id;
  await eq((await call(env, '/api/roam/letters/' + rid + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.61' },
  })).status, 200, 'DO 举报：准备数据应成功');
  ok(fc.stores.get('roam-rep:' + rid) && fc.stores.get('roam-rep:' + rid).has('report'),
    'DO 举报：举报后对象内应留有 report 状态');
  const del = await call(env, '/api/roam/letters/' + rid + '/delete', {
    method: 'POST', body: { deleteToken: made.deleteToken },
  });
  await eq(del.status, 200, '自助删除应 200');
  ok(!(fc.stores.get('roam-rep:' + rid) && fc.stores.get('roam-rep:' + rid).has('report')),
    '自助删除后应清理举报 DO 状态');

  const aenv = await adminEnv({ COUNTERS: fc, ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const am = await (await call(aenv, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.62' },
    body: { publicAck: true, body: '后台删除也要清举报对象。' },
  })).json();
  const aid = am.letter.id;
  await call(aenv, '/api/roam/letters/' + aid + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.63' },
  });
  const { cookie } = await loginAdmin(aenv);
  await eq((await call(aenv, '/admin/api/roam/letters/' + aid, {
    method: 'DELETE', headers: adminHeaders(cookie),
  })).status, 200, '后台删除漫游信应 200');
  ok(!(fc.stores.get('roam-rep:' + aid) && fc.stores.get('roam-rep:' + aid).has('report')),
    '后台删除后应清理举报 DO 状态');

  // 3) 举报计数 DO 写入失败时释放刚占用的 IP 限频名额
  const baseC = new FakeCounters();
  const flaky = {
    idFromName: n => baseC.idFromName(n),
    get: id => String(id).startsWith('roam-rep:')
      ? { fetch: () => Promise.reject(new Error('do_down')) }
      : baseC.get(id),
  };
  const fenv = makeEnv({ COUNTERS: flaky, ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const fm = await (await call(fenv, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.64' },
    body: { publicAck: true, body: '举报失败释放名额。' },
  })).json();
  const fres = await call(fenv, '/api/roam/letters/' + fm.letter.id + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.65' },
  });
  await eq(fres.status, 503, '举报计数 DO 失败应 503');
  const slots = [...baseC.stores.entries()].filter(([k]) => k.startsWith('roam-report-ip:'));
  ok(slots.length === 1 && Number((slots[0][1].get('create') || {}).n || 0) === 0,
    '举报失败应释放已占用的 IP 限频名额');

  // 4) 每小时 cron 增量补建最近漫游信缺失的 roamid 索引
  const cenv = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const cm = await (await call(cenv, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.66' },
    body: { publicAck: true, body: '定时补索引。' },
  })).json();
  const ckey = cenv.LETTERS.map.get('roamid:' + cm.letter.id).value;
  await cenv.LETTERS.delete('roamid:' + cm.letter.id);
  await worker.scheduled({}, cenv, ctx);
  await flushCtx();
  const cidx = cenv.LETTERS.map.get('roamid:' + cm.letter.id);
  ok(cidx && cidx.value === ckey, '每小时 cron 应补建最近漫游信的 roamid 索引');

  // 5) 日配额 hour 语义简化、README 不写死断言数
  ok(!w28.includes('dayHour') && w28.includes("'roam-global:' + dayKey, '/create/reserve', { hour: 0"),
    '全站日配额 hour 语义应简化为 0');
  ok(!readme28.includes('1202 条断言') && readme28.includes('断言数以实跑输出为准'),
    'README 不应写死单测断言数量');
}

async function testRound29CronCleanupAndE2eState() {
  const read29 = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  const w29 = read29('./index.js');
  const cfg29 = read29('../playwright.config.mjs');
  ok(w29.includes('async function forEachLimited') &&
    w29.includes("evt: 'roam_index_repair', checked, repaired, cleaned"),
    'cron 修复应有限并发读取并记录清理数量');
  ok(cfg29.includes('mkdtempSync') && cfg29.includes('globalTeardown') &&
    cfg29.includes('--persist-to') && !cfg29.includes('.wrangler/e2e-turnstile') &&
    existsSync(new URL('../tests/e2e/global-teardown.mjs', import.meta.url)),
    'E2E 应使用独立临时状态目录并在结束时清理');

  const env = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const plant = async (ip, body) => (await (await call(env, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': ip },
    body: { publicAck: true, body },
  })).json()).letter.id;
  const liveId = await plant('198.51.100.70', '保留的树。');
  const deadId = await plant('198.51.100.71', '主记录会被删的树。');
  const liveKey = env.LETTERS.map.get('roamid:' + liveId).value;
  const deadKey = env.LETTERS.map.get('roamid:' + deadId).value;
  // 模拟 TTL 到期/被清理后只剩悬空索引，以及指向不存在记录、值非法的索引
  await env.LETTERS.delete(deadKey);
  await env.LETTERS.put('roamid:orphan9x', 'roam:9999999999999:orphan9x');
  await env.LETTERS.put('roamid:badidx9x', 'not-a-roam-key');
  await worker.scheduled({}, env, ctx);
  await flushCtx();
  ok(env.LETTERS.map.has(liveKey) && env.LETTERS.map.has('roamid:' + liveId) &&
    env.LETTERS.map.get('roamid:' + liveId).value === liveKey, 'cron 不应误删有效索引');
  ok(!env.LETTERS.map.has('roamid:' + deadId), 'cron 应清理主记录已不存在的悬空索引');
  ok(!env.LETTERS.map.has('roamid:orphan9x'), 'cron 应清理指向不存在记录的索引');
  ok(!env.LETTERS.map.has('roamid:badidx9x'), 'cron 应清理值非法的索引');

  // KV 抖动读失败时不能把索引当悬空删掉
  const fenv = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const fid = (await (await call(fenv, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.72' },
    body: { publicAck: true, body: 'KV 抖动不能误删。' },
  })).json()).letter.id;
  const origGet = fenv.LETTERS.get.bind(fenv.LETTERS);
  fenv.LETTERS.get = async (k, o) => {
    if (String(k).startsWith('roam:')) throw new Error('kv_down');
    return origGet(k, o);
  };
  await worker.scheduled({}, fenv, ctx);
  await flushCtx();
  ok(fenv.LETTERS.map.has('roamid:' + fid), 'KV 读失败时不应误删漫游索引');
}

async function testRound30QuotaAlarmAndRetention() {
  // 1) 全站日配额：DO 闹钟必须在次日重置时间，不能被算成 1970 年立即触发
  const fakeG = new FakeCounters();
  const envG = makeEnv({ COUNTERS: fakeG, ROAM_RATE_LIMIT: '10', ROAM_GLOBAL_DAILY_LIMIT: '2' });
  const postG = ip => call(envG, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': ip },
    body: { publicAck: true, body: '全站配额闹钟。' },
  });
  await eq((await postG('198.51.100.80')).status, 200, '日配额：第 1 棵应成功');
  await eq((await postG('198.51.100.81')).status, 200, '日配额：第 2 棵应成功');
  const dayKey = new Date().toISOString().slice(0, 10);
  const gId = 'roam-global:' + dayKey;
  const gAlarm = fakeG.alarms.get(gId) || 0;
  ok(gAlarm > Date.now() + 3000, '日配额 DO 闹钟应设在未来（不能是 1970 年立即触发）');
  const gStore = fakeG.stores.get(gId);
  ok(gStore && gStore.get('create') && gStore.get('create').n === 2, '日配额计数记录不应被提前清掉');
  const third = await postG('198.51.100.82');
  await eq(third.status, 429, '日配额：第 3 棵应被全站上限拦住');
  await eq((await third.json()).error, 'global_rate_limited', '日配额：错误码');
  // 模拟跨日：resetAt 到过去后闹钟应清掉计数记录
  gStore.get('create').resetAt = Math.floor(Date.now() / 1000) - 1;
  await fakeG.objects.get(gId).alarm();
  ok(!gStore.has('create'), '日配额：过期计数记录应被闹钟清理');

  // 2) 举报 DO 状态带 180 天过期时间，到期由闹钟清理，过期后计数重新开始
  const fakeR = new FakeCounters();
  const envR = makeEnv({ COUNTERS: fakeR, ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const rl = await (await call(envR, '/api/roam/letters', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.83' },
    body: { publicAck: true, body: '举报保留期。' },
  })).json();
  await eq((await call(envR, '/api/roam/letters/' + rl.letter.id + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.84' },
  })).status, 200, '举报：首次应 200');
  const rId = 'roam-rep:' + rl.letter.id;
  const rStore = fakeR.stores.get(rId);
  const nowSec = Math.floor(Date.now() / 1000);
  const rRec = rStore.get('report');
  ok(rRec && rRec.expiresAt >= nowSec + 179 * 86400, '举报 DO 状态应带 180 天过期时间');
  ok((fakeR.alarms.get(rId) || 0) > Date.now() + 179 * 86400 * 1000, '举报 DO 应设置到期闹钟');
  rRec.expiresAt = nowSec - 1;
  await fakeR.objects.get(rId).alarm();
  ok(!rStore.has('report'), '举报 DO 过期状态应被闹钟清理');
  const repAgain = await (await call(envR, '/api/roam/letters/' + rl.letter.id + '/report', {
    method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.84' },
  })).json();
  await eq(repAgain.reports, 1, '举报状态过期后重新计数应为 1');

  // 3) 打开次数 DO：/value 为 0 时不落盘空记录；/open 带过期时间并由闹钟清理
  const fakeV = new FakeCounters();
  const envV = makeEnv({ COUNTERS: fakeV });
  const made = await create(envV, {}, {});
  const lid = made.data.id;
  await eq((await call(envV, '/api/letters/' + lid)).status, 200, '读取信件应成功');
  const vId = 'view:' + lid;
  const vStore = fakeV.stores.get(vId);
  ok(!(vStore && vStore.has('views')), '/value 计数为 0 时不应为预览/读取落盘空记录');
  await eq((await call(envV, '/api/letters/' + lid + '/opened', { method: 'POST', body: {} })).status, 200, '打开上报应成功');
  const vRec = fakeV.stores.get(vId) && fakeV.stores.get(vId).get('views');
  ok(vRec && vRec.v === 1 && vRec.expiresAt > nowSec, '打开次数应记录过期时间');
  ok((fakeV.alarms.get(vId) || 0) > Date.now(), '打开次数 DO 应设置到期闹钟');
  vRec.expiresAt = nowSec - 1;
  await fakeV.objects.get(vId).alarm();
  ok(!fakeV.stores.get(vId).has('views'), '过期的打开次数应被闹钟清理');
  // 读取/管理页等 /value 路径重建记录时也要带过期时间，否则会绕过 30 天清理
  fakeV.alarms.delete(vId);
  await eq((await call(envV, '/api/letters/' + lid)).status, 200, '/value 路径：再次读取信件应成功');
  const vRec2 = fakeV.stores.get(vId).get('views');
  ok(vRec2 && vRec2.v === 1 && vRec2.expiresAt > nowSec + 30 * 86400 && vRec2.expiresAt < nowSec + 65 * 86400,
    '/value 读取路径重建的打开次数记录也应带过期时间');
  ok((fakeV.alarms.get(vId) || 0) > Date.now(), '/value 重建记录后应重新设置到期闹钟');

  // 5) 同一个 DO 里 create / views / report 共存时，闹钟只能设最早到期的那一个，不能被后写覆盖
  const fakeM = new FakeCounters();
  const mixName = 'mixed:alarm:1';
  const stubM = fakeM.get(mixName);
  const postM = (p, b) => stubM.fetch('https://counters.internal' + p, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b),
  }).then(r => r.json());
  const hourNow = Math.floor(nowSec / 3600);
  const createReset = (hourNow + 1) * 3600;
  const farExp = nowSec + 7200;
  ok((await postM('/create/reserve', { hour: hourNow, limit: 5 })).ok, '混合对象：create 应预留成功');
  ok((await postM('/open', { base: 0, max: 10, expiresAt: farExp })).ok, '混合对象：open 应成功');
  ok((await postM('/report', { ipHash: 'mix-ip', dedupe: 86400, retention: 30 * 86400 })).ok, '混合对象：report 应成功');
  await eq(fakeM.alarms.get(mixName), createReset * 1000 + 60000,
    '同一 DO 多记录共存时应把闹钟设成最早到期（create），不被后写的 views/report 覆盖');
  // 一次闹钟同时清掉多个已到期记录，并把闹钟重设到剩余记录里最早的到期时间
  const mStore = fakeM.stores.get(mixName);
  mStore.get('create').resetAt = nowSec - 1;
  mStore.get('report').expiresAt = nowSec - 1;
  await fakeM.objects.get(mixName).alarm();
  ok(!mStore.has('create') && !mStore.has('report') && mStore.has('views'),
    '一次闹钟应清理全部已到期的 create/report，并保留未到期的 views');
  await eq(fakeM.alarms.get(mixName), farExp * 1000 + 60000,
    '清理后应把闹钟重设到剩余记录里最早的到期时间（views）');

  // 4) 回查「我种过的树」时校验索引指向的记录 id，写坏的索引不能把别的信当成目标
  const envI = makeEnv({ ROAM_RATE_LIMIT: '50', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const plant = body => call(envI, '/api/roam/letters', {
    method: 'POST', body: { publicAck: true, body },
  }).then(r => r.json());
  const a = await plant('索引校验 A。');
  const b = await plant('索引校验 B。');
  await envI.LETTERS.put('roamid:' + a.letter.id, envI.LETTERS.map.get('roamid:' + b.letter.id).value);
  const back = await (await call(envI, '/api/roam/letters?ids=' + a.letter.id + ',' + b.letter.id)).json();
  const gotA = back.letters.find(x => x.id === a.letter.id);
  ok(back.letters.length === 2 && gotA && gotA.body.includes('索引校验 A') &&
    !back.missing.includes(a.letter.id) && !back.pending.includes(a.letter.id),
    '回查应按 id 校验索引，写坏的索引应回退扫描并命中自己的记录');
  ok(envI.LETTERS.map.get('roamid:' + a.letter.id).value.endsWith(':' + a.letter.id),
    '回查应把写坏的 roamid 索引修复回正确记录');
}

async function testRound33RoamShareOldLetters() {
  // 1) 列表仍只返回最新 60 封，但按 id 回查 / 分享页要能拿到窗口外的旧信
  const env = makeEnv({ ROAM_RATE_LIMIT: '500', ROAM_GLOBAL_DAILY_LIMIT: '500' });
  const nowMs = Date.now();
  const TTL = 180 * 86400;
  // 写入 610 封（超过 3 页回退扫描窗口 600 键），直接塞进内存 KV 加速准备
  for (let i = 0; i < 610; i++) {
    const id = 'old' + String(i).padStart(5, '0');
    const key = 'roam:' + String(9999999999999 - (nowMs - i * 1000)).padStart(13, '0') + ':' + id;
    env.LETTERS.map.set(key, {
      value: JSON.stringify({
        id, to: '路人', from: '旧树', body: '旧信 ' + i, theme: 'leaves',
        createdAt: Math.floor((nowMs - i * 1000) / 1000),
      }),
      metadata: null, expirationTtl: TTL,
    });
    env.LETTERS.map.set('roamid:' + id, { value: key, metadata: null, expirationTtl: TTL });
  }
  const listRes = await call(env, '/api/roam/letters');
  await eq(listRes.status, 200, '公开列表应 200');
  const list = await listRes.json();
  await eq(list.letters.length, 60, '公开列表仍只返回最新 60 封');
  ok(list.letters.some(l => l.id === 'old00000') && !list.letters.some(l => l.id === 'old00060'),
    '列表应含最新信、不含第 61 封以后的旧信');
  const byId = await (await call(env, '/api/roam/letters?ids=old00609')).json();
  ok(byId.letters.length === 1 && byId.letters[0].id === 'old00609' && byId.letters[0].body === '旧信 609' &&
    byId.missing.length === 0 && byId.pending.length === 0,
    '按 id 回查应能拿到不在最近 60 封里的旧信');
  const page = await call(env, '/roam/l/old00609');
  await eq(page.status, 200, '窗口外旧信的分享页应 200');
  const html = await page.text();
  ok(html.includes('content="0; url=/roam?planted=old00609&amp;from=share"'),
    '分享页回跳应带 from=share 参数供前端区分提示');
  // 缺索引且超出 3 页扫描窗口（600 键）的旧信：按 id 回查为 pending（不能当成 missing）
  await env.LETTERS.delete('roamid:old00609');
  const pend = await (await call(env, '/api/roam/letters?ids=old00609')).json();
  ok(pend.pending.includes('old00609') && pend.missing.length === 0,
    '缺索引且超出扫描窗口时应返回 pending 而非 missing');

  // 2) 前端：planted 不在列表里时按 id 回查兜底；分享与已失效有各自提示
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(roamSrc.includes('async function fetchLetterById') && roamSrc.includes("'/api/roam/letters?ids='") &&
    roamSrc.includes("params.get('from') === 'share'") && roamSrc.includes('plantedSettled') &&
    roamSrc.includes('roam.shared_hint') && roamSrc.includes('roam.planted_gone'),
    '漫游页应在 planted 不在列表时按 id 回查，并区分分享/失效提示');
  const i18nSrc = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  ok(i18nSrc.includes("'roam.shared_hint'") && i18nSrc.includes("'roam.planted_gone'"),
    'i18n 缺少分享树与已失效提示文案');
  // 3) 并发读取：列表与按 id 回查使用 mapLimit，避免逐条串行等 KV
  const wSrc = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  ok(wSrc.includes('const rows = await mapLimit(keys, 8,') &&
    wSrc.includes('const lookedUp = await mapLimit(ids, 8,') &&
    wSrc.includes('const rows = await mapLimit(cand, 8,'),
    '漫游列表与按 id 回查应使用有限并发读取');
}

async function testRound34RoamBrowsePagination() {
  // 1) 公开列表分页：默认最新 60 封 + nextCursor，按游标继续翻到更早，非法游标 400
  const env = makeEnv();
  const nowMs = Date.now();
  const TTL = 180 * 86400;
  const total = 85;
  for (let i = 0; i < total; i++) {
    const id = 'pg' + String(i).padStart(4, '0');
    const key = 'roam:' + String(9999999999999 - (nowMs - i * 1000)).padStart(13, '0') + ':' + id;
    env.LETTERS.map.set(key, {
      value: JSON.stringify({
        id, to: '路人', from: '翻信人', body: '第 ' + i + ' 封', theme: 'leaves',
        createdAt: Math.floor((nowMs - i * 1000) / 1000),
      }),
      metadata: null, expirationTtl: TTL,
    });
  }
  let res = await call(env, '/api/roam/letters');
  await eq(res.status, 200, '默认列表应 200');
  ok((res.headers.get('cache-control') || '').includes('max-age=30'), '默认列表保持 30 秒公开缓存');
  let data = await res.json();
  await eq(data.letters.length, 60, '默认列表仍返回最新 60 封');
  ok(typeof data.nextCursor === 'string' && data.nextCursor.length > 0, '默认列表应返回 nextCursor');
  ok(data.letters[0].body === '第 0 封' && !data.letters.some(l => l.body === '第 60 封'),
    '列表顺序为最新在前，不含第 60 封以后');
  res = await call(env, '/api/roam/letters?limit=999&cursor=' + encodeURIComponent(data.nextCursor));
  await eq(res.status, 200, '游标翻页应 200');
  await eq(res.headers.get('cache-control'), 'no-store', '游标翻页不应被边缘缓存');
  const page2 = await res.json();
  await eq(page2.letters.length, 20, 'limit 应被限制在每页最多 20 封');
  ok(page2.letters[0].body === '第 60 封' && page2.letters[19].body === '第 79 封',
    '第二页应接着第 60 封往后排');
  ok(typeof page2.nextCursor === 'string', '还有更早的信时 nextCursor 应继续给出');
  const page3 = await (await call(env, '/api/roam/letters?cursor=' + encodeURIComponent(page2.nextCursor))).json();
  await eq(page3.letters.length, 5, '最后一页应只剩 5 封');
  ok(page3.letters[0].body === '第 80 封' && page3.letters[4].body === '第 84 封' && page3.nextCursor === null,
    '最后一页应到尽头且 nextCursor 为 null');
  res = await call(env, '/api/roam/letters?cursor=' + encodeURIComponent('@@@bad@@@'));
  await eq(res.status, 400, '非法游标应 400');
  await eq((await res.json()).error, 'bad_cursor', '非法游标错误码');
  await eq(res.headers.get('cache-control'), 'no-store', '非法游标响应不缓存');

  // 2) 前端：路边的信面板（搜索已加载的信、读整封、加载更早）
  const html = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  ok(html.includes('id="browseBtn"') && html.includes('id="browseDialog"') &&
    html.includes('id="browseSearch"') && html.includes('id="browseMore"') &&
    html.includes('加载更早的信'), '漫游页应含路边的信面板与搜索/加载更多控件');
  const src = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  ok(src.includes('function renderBrowse') && src.includes('function openBrowse') &&
    src.includes("'/api/roam/letters?limit=20&cursor='") &&
    src.includes("read.textContent = '读整封'") && src.includes('showLetter(l)'),
    '漫游前端应支持浏览已加载的信、搜索与游标加载更早');
  const wSrc = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  ok(wSrc.includes('async function listRoamLettersPage') && wSrc.includes("error: 'bad_cursor'") &&
    wSrc.includes('nextCursor: page.nextCursor'),
    'Worker 缺少公开列表游标分页实现');
}

/* ---------- 第三十五轮：后台漫游公开信游标分页与服务端筛选 ---------- */
async function testRound35AdminRoamPagination() {
  const env = await adminEnv();
  const { cookie } = await loginAdmin(env);
  const nowMs = Date.now();
  const TTL = 180 * 86400;
  const seed = (e, n, mark) => {
    for (let i = 0; i < n; i++) {
      const id = mark + String(i).padStart(4, '0');
      const key = 'roam:' + String(9999999999999 - (nowMs - i * 1000)).padStart(13, '0') + ':' + id;
      const old = i === n - 1;
      e.LETTERS.map.set(key, {
        value: JSON.stringify({
          id, to: old ? '旧友甲' : '路人', from: old ? '远行乙' : '写信人',
          body: old ? '很旧的一封针叶信' : '公开信 ' + i,
          theme: old ? 'maple' : 'leaves', createdAt: Math.floor((nowMs - i * 1000) / 1000),
        }),
        metadata: null, expirationTtl: TTL,
      });
    }
  };
  seed(env, 45, 'ap');
  env.LETTERS.map.set('roamrep:ap0000', {
    value: JSON.stringify({ count: 3, lastAt: Math.floor(nowMs / 1000) }),
    metadata: null, expirationTtl: TTL,
  });

  let res = await call(env, '/admin/api/roam/letters', { headers: adminHeaders(cookie) });
  await eq(res.status, 200, '后台漫游分页列表应 200');
  let data = await res.json();
  await eq(data.letters.length, 20, '后台漫游列表默认每页 20 封');
  ok(typeof data.nextCursor === 'string' && data.nextCursor.length > 0, '后台漫游列表应返回 nextCursor');
  ok(data.letters[0].id === 'ap0000' && data.letters[19].id === 'ap0019', '后台漫游列表最新在前');
  ok(data.letters[0].reports === 3, '后台漫游列表附带举报数');
  ok(!('_key' in data.letters[0]) && !('deleteHash' in data.letters[0]), '后台漫游列表不泄露内部字段');
  await eq(data.scanned, 20, '无筛选时只扫描本页');
  await eq(data.scanCapped, false, '无筛选时不算触顶');

  res = await call(env, '/admin/api/roam/letters?limit=999&cursor=' + encodeURIComponent(data.nextCursor),
    { headers: adminHeaders(cookie) });
  await eq(res.status, 200, '后台翻页应 200');
  const p2 = await res.json();
  await eq(p2.letters.length, 25, '第二页应剩 25 封');
  ok(p2.letters[0].id === 'ap0020' && p2.letters[24].id === 'ap0044', '第二页按顺序接着排，limit 上限生效');
  ok(p2.nextCursor === null, '到尽头 nextCursor 为 null');

  res = await call(env, '/admin/api/roam/letters?cursor=' + encodeURIComponent('@@bad@@'),
    { headers: adminHeaders(cookie) });
  await eq(res.status, 400, '后台非法游标应 400');
  await eq((await res.json()).error, 'bad_cursor', '后台非法游标错误码');
  await eq(res.headers.get('cache-control'), 'no-store', '后台响应不缓存');

  // 服务端筛选：跨页命中最早的一封
  res = await call(env, '/admin/api/roam/letters?q=' + encodeURIComponent('针叶'), { headers: adminHeaders(cookie) });
  data = await res.json();
  await eq(data.letters.length, 1, '关键词筛选应命中最早的一封');
  ok(data.letters[0].id === 'ap0044', '关键词筛选可跨页命中');
  await eq(data.scanned, 45, '筛选应扫描全部 45 封');
  await eq(data.scanCapped, false, '未达扫描上限不应标记触顶');
  data = await (await call(env, '/admin/api/roam/letters?to=' + encodeURIComponent('旧友甲'),
    { headers: adminHeaders(cookie) })).json();
  ok(data.letters.length === 1 && data.letters[0].id === 'ap0044', '收件人筛选生效');
  data = await (await call(env, '/admin/api/roam/letters?from=' + encodeURIComponent('远行乙') + '&theme=maple',
    { headers: adminHeaders(cookie) })).json();
  await eq(data.letters.length, 1, '署名+主题筛选生效');
  data = await (await call(env, '/admin/api/roam/letters?theme=custom',
    { headers: adminHeaders(cookie) })).json();
  await eq(data.letters.length, 0, '没有匹配主题时返回空');
  await eq(data.nextCursor, null, '无匹配且扫到底时 nextCursor 为 null');

  // 扫描上限：300 封里只有最旧一封匹配，首轮扫 240 封触顶，下一页继续找到
  const big = await adminEnv();
  seed(big, 300, 'bp');
  const bigLogin = await loginAdmin(big);
  res = await call(big, '/admin/api/roam/letters?to=' + encodeURIComponent('旧友甲'),
    { headers: adminHeaders(bigLogin.cookie) });
  data = await res.json();
  await eq(data.letters.length, 0, '首轮扫描到上限前未命中');
  await eq(data.scanCapped, true, '首轮应标记触顶');
  ok(typeof data.nextCursor === 'string', '触顶时保留 nextCursor 供继续');
  await eq(data.scanned, 200, '首轮按扫描上限扫描 200 封后停止');
  res = await call(big, '/admin/api/roam/letters?to=' + encodeURIComponent('旧友甲') +
    '&cursor=' + encodeURIComponent(data.nextCursor), { headers: adminHeaders(bigLogin.cookie) });
  data = await res.json();
  await eq(data.letters.length, 1, '下一页应找到最旧的一封');
  ok(data.letters[0].id === 'bp0299', '跨轮游标继续扫描能命中');
  await eq(data.scanCapped, false, '扫到底不再标记触顶');
  await eq(data.scanned, 100, '续扫只读剩余的 100 封');
  await eq(data.nextCursor, null, '扫完最后 nextCursor 为 null');

  // 同一页里匹配项多于 limit 时，游标推进不能跳过未返回的匹配项
  const seenIds = [];
  let cursor = null;
  for (let round = 0; round < 10; round++) {
    const url = '/admin/api/roam/letters?q=' + encodeURIComponent('公开信') +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const pg = await (await call(env, url, { headers: adminHeaders(cookie) })).json();
    for (const l of pg.letters) seenIds.push(l.id);
    cursor = pg.nextCursor;
    if (!cursor) break;
  }
  await eq(seenIds.length, 44, '筛选翻完应恰好得到 44 封匹配信');
  await eq(new Set(seenIds).size, 44, '逐页筛选不重不漏');

  // 前端：后台漫游列表改为游标分页 + 服务端筛选 + 失效游标提示
  const adminSrc = readFileSync(new URL('./admin-page.js', import.meta.url), 'utf8');
  ok(adminSrc.includes('function roamQueryParams') && adminSrc.includes("api('/admin/api/roam/letters?'") &&
    adminSrc.includes('state.nextCursor = d.nextCursor || null') &&
    adminSrc.includes('筛选本次已扫描') && adminSrc.includes('bad_cursor') &&
    adminSrc.includes('本页内举报多的在前'),
    '后台漫游列表应支持游标分页、筛选扫描提示与失效游标提示');
  ok(!adminSrc.includes('本地过滤最新 200 封'), '后台漫游列表文案应更新为分页口径');
  const wSrc = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  ok(!wSrc.includes('async function listRoamLetters(env') && wSrc.includes('async function adminRoamLetters(env, url)'),
    '旧的无分页列表函数应已移除，后台列表复用游标分页');
}

/* ---------- 第三十六轮：本机「我的信件盒」与保存管理入口 ---------- */
async function testRound36LetterBox() {
  const box = await import('../public/js/box.js');
  const ID = 'bx12345';
  const KEY = 'managekey_123456';
  const MANAGE = 'https://caducous.indevs.in/m/' + ID + '#k=' + KEY;

  // 1) 管理链接校验与撤回密钥提取
  await eq(box.manageKeyOf(MANAGE), KEY, '应从管理链接提取撤回密钥');
  await eq(box.manageKeyOf('/m/' + ID + '#k=' + KEY), KEY, '相对管理链接也应提取密钥');
  await eq(box.manageKeyOf('https://x/m/' + ID + '#x=' + KEY), '', '错误片段不应提取密钥');
  await eq(box.manageKeyOf('https://x/m/' + ID + '#k=短'), '', '过短密钥应拒绝');
  const hadLocation = 'location' in globalThis;
  const prevLocation = globalThis.location;
  globalThis.location = { origin: 'https://caducous.indevs.in' };
  try {
    await eq(box.normalizeManage(ID, MANAGE), MANAGE, '同源管理链接应通过校验');
    await eq(box.normalizeManage(ID, '/m/' + ID + '#k=' + KEY), MANAGE, '相对管理链接应补全当前站点');
    await eq(box.normalizeManage(ID, 'https://evil.example/m/' + ID + '#k=' + KEY), '', '跨站管理链接应拒绝');
    await eq(box.normalizeManage(ID, 'https://caducous.indevs.in/m/' + ID + '?x=1#k=' + KEY), '', '带查询参数的管理链接应拒绝');
    await eq(box.normalizeManage('other12', MANAGE), '', 'id 不匹配的管理链接应拒绝');
  } finally {
    // eslint-disable-next-line require-atomic-updates -- 单测临时模拟浏览器 location，结束后在 finally 还原
    if (hadLocation) globalThis.location = prevLocation; else delete globalThis.location;
  }

  // 2) 记录校验：字段白名单、长度截断、控制字符剥离、默认值
  const nowSec = 1800000000;
  const rec = box.sanitizeBoxRecord({
    id: ID, theme: 'maple', to: ' 小\u0000满\n', from: '阿树', createdAt: 1799999000,
    expiresAt: 1802591000, maxViews: 3, locked: true, manage: MANAGE, savedAt: 1799999001,
    body: '不应保存的正文', password: 'secret', extra: { a: 1 },
  }, nowSec);
  ok(rec && rec.id === ID && rec.theme === 'maple', '有效记录应保留核心字段');
  ok(rec.to === '小满' && rec.from === '阿树', '姓名应去除控制字符并截断空白');
  ok(rec.maxViews === 3 && rec.locked === true && rec.expiresAt === 1802591000, '次数/加密/过期时间应保留');
  ok(!('body' in rec) && !('password' in rec) && !('extra' in rec), '信件盒记录不得保存正文、密码或未知字段');
  await eq(box.sanitizeBoxRecord({ id: 'BAD', manage: MANAGE }), null, '非法 id 应拒绝');
  await eq(box.sanitizeBoxRecord({ id: ID, manage: 'https://x/other' }), null, '非法管理链接应拒绝');
  await eq(box.sanitizeBoxRecord({ id: ID, manage: MANAGE, theme: 'unknown' }).theme, 'leaves', '未知主题回退默认封面');
  await eq(box.sanitizeBoxRecord({ id: ID, manage: MANAGE, maxViews: 9 }).maxViews, 0, '非法次数选项回退不限次数');
  await eq(box.sanitizeBoxRecord(null), null, '空记录应拒绝');

  // 3) 状态推导：已撤回 > 已过期 > 可管理
  await eq(box.boxStatus(rec, nowSec), 'active', '未撤回未过期应为可管理');
  await eq(box.boxStatus({ ...rec, expiresAt: nowSec - 1 }, nowSec), 'expired', '过了有效期应为已过期');
  await eq(box.boxStatus({ ...rec, revokedAt: nowSec, expiresAt: nowSec - 1 }, nowSec), 'revoked', '已撤回优先于已过期');

  // 4) 导出备份不含正文，导入严格校验并合并
  const backup = box.buildBoxBackup([{ ...rec, body: '秘密正文' }], nowSec);
  ok(backup.includes('"app": "shuxin-box"') && backup.includes(ID) && backup.includes(KEY),
    '备份应含格式标记与管理入口');
  ok(!backup.includes('秘密正文') && !backup.includes('"body"'), '备份不应包含正文');
  await eq(box.parseBoxImport('not json').error, 'bad_json', '坏 JSON 应报 bad_json');
  await eq(box.parseBoxImport('{"app":"other","v":1,"letters":[]}').error, 'bad_format', '非信件盒备份应报 bad_format');
  await eq(box.parseBoxImport(JSON.stringify({ app: 'shuxin-box', v: 1, letters: new Array(1001).fill({}) })).error, 'too_many', '超过 1000 条应拒绝');
  const parsed = box.parseBoxImport(JSON.stringify({
    app: 'shuxin-box', v: 1, letters: [
      { id: ID, manage: '/m/' + ID + '#k=' + KEY, savedAt: 100, to: '旧' },
      { id: 'bad id', manage: MANAGE },
      { id: 'zz98765', manage: '/m/zz98765#k=' + KEY, savedAt: 90 },
    ],
  }));
  ok(parsed.ok && parsed.letters.length === 2 && parsed.skipped === 1, '导入应跳过非法记录并保留合法记录');

  // 5) 合并：同 id 取较新的保存时间，撤回标记取最大
  const merged = box.mergeBoxRecords(
    [{ id: ID, manage: MANAGE, savedAt: 200, to: '新', revokedAt: 0, maxViews: 3 }],
    [
      { id: ID, manage: MANAGE, savedAt: 100, to: '旧', revokedAt: 555 },
      { id: 'new12345', manage: '/m/new12345#k=' + KEY, savedAt: 50 },
    ],
  );
  await eq(merged.added, 1, '合并应统计新增');
  await eq(merged.updated, 1, '合并应统计更新');
  const kept = merged.records.find(r => r.id === ID);
  ok(kept.to === '新' && kept.revokedAt === 555, '合并应保留较新记录并保留撤回标记');
  ok(merged.records[0].id === ID && merged.records[1].id === 'new12345', '合并结果按保存时间倒序');

  // 6) 前端接入：入口、弹窗、保存步骤、自动入盒、撤回同步与预缓存
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  ok(html.includes('id="boxBtn"') && html.includes('id="boxDialog"') &&
    html.includes('id="boxExport"') && html.includes('id="boxImport"') &&
    html.includes('id="boxPrune"') && html.includes('id="boxClear"') &&
    html.includes('id="saveStatus"') && html.includes('id="manageExportBtn"') &&
    html.includes('id="manageOpenBox"') && html.includes('保存管理入口'),
    '首页应有信件盒入口、弹窗与管理入口保存步骤');
  ok(html.includes('清理浏览器数据') && html.includes('不会上传服务器'),
    '信件盒应明确本机存储与清理数据风险');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  ok(appSrc.includes("from './box.js?v=") && appSrc.includes('saveBoxForLink(r.data') &&
    appSrc.includes('letterBox.update(r.id, { revokedAt') && appSrc.includes('function openBoxDialog') &&
    appSrc.includes('buildBoxBackup(boxRecords)') && appSrc.includes('letterBox.importText(text)') &&
    appSrc.includes('letterBox.prune()') && appSrc.includes('letterBox.clear()'),
    '前端应自动入盒并在撤回/导出/导入/清理中同步本机记录');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  ok(swSrc.includes("./js/box.js?v="), 'Service Worker 应预缓存信件盒模块');
  const cssSrc = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  ok(cssSrc.includes('--radius-m:') && cssSrc.includes('--warn-bg:') && cssSrc.includes('--font-reading:') &&
    cssSrc.includes('.box-dialog') && cssSrc.includes('.save-status'), '样式应包含语义 Token 与信件盒组件样式');
}

/* ---------- 第三十八轮：纯净阅读模式与阅读偏好 ---------- */
async function testRound38ReaderMode() {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const privacy = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const e2e = readFileSync(new URL('../tests/e2e/reader.spec.mjs', import.meta.url), 'utf8');

  // 1) 首页阅读层结构：入口、阅读层、工具栏（字号/行距/纸色/字体）与底部固定操作区
  ok(html.includes('id="readerBtn"') && html.includes('id="readerDialog"') &&
    html.includes('id="readerBody"') && html.includes('id="readerMeta"') && html.includes('id="readerSign"') &&
    html.includes('id="readerClose"') && html.includes('id="readerClose2"') &&
    html.includes('id="readerReply"') && html.includes('id="readerWrite" href="./?write=1"') &&
    html.includes('id="readerRegrow"'),
    '首页应有阅读模式入口、全屏阅读层与底部操作区');
  ok(html.includes('data-reader-size="17"') && html.includes('data-reader-size="20"') && html.includes('data-reader-size="23"') &&
    html.includes('data-reader-lh="1.65"') && html.includes('data-reader-lh="1.95"') && html.includes('data-reader-lh="2.3"') &&
    html.includes('data-reader-theme="paper"') && html.includes('data-reader-theme="eye"') && html.includes('data-reader-theme="dark"') &&
    html.includes('data-reader-font="serif"') && html.includes('data-reader-font="sans"') &&
    html.includes('宋体') && html.includes('黑体'),
    '阅读工具栏应提供字号/行距/纸色/宋体黑体四组选项');
  ok(html.indexOf('id="readerDialog"') < html.indexOf('id="boxDialog"'),
    '阅读层应位于普通弹窗之前，保持遮罩层级稳定');

  // 2) 样式：阅读字体栈、全屏高度、阅读栏宽、44px 触控目标与安全区
  ok(css.includes('--font-reading:') && css.includes('--font-reading-sans:') &&
    css.includes('font-family:var(--reader-font,var(--font-reading))'),
    '阅读正文应使用可切换的阅读字体栈，而不是像素字体');
  ok(css.includes('dialog.reader{') && css.includes('height:100vh;height:100dvh') &&
    css.includes('.reader-article{') && css.includes('max-width:760px') &&
    css.includes('white-space:pre-wrap'),
    '阅读层应全屏铺满并限制阅读栏宽');
  ok(css.includes('.reader-close{min-height:44px') && css.includes('.reader-seg button{min-height:44px;min-width:44px') &&
    css.includes('.reader-actions .pill{flex:1 1 120px;height:44px') &&
    css.includes('env(safe-area-inset-bottom)') && css.includes('env(safe-area-inset-top)'),
    '阅读层核心按钮触控目标应不小于 44px 并避开安全区');
  ok(css.includes('.reader[data-reader-theme="dark"] .reader-sheet') &&
    css.includes('.reader[data-reader-theme="eye"] .reader-sheet') &&
    css.includes('.reader[data-reader-theme="dark"] .reader-actions .pill{'),
    '阅读层应有浅色/护眼/深色三套纸色及深色操作区对比度');

  // 3) 交互：入口绑定、关闭恢复焦点、偏好只存本机、长文提示、回信预填
  ok(appSrc.includes("const READER_PREF_KEY = 'shuxin-reader-prefs-v1'") &&
    appSrc.includes('const READER_FONTS = ') && appSrc.includes('function openReader()') &&
    appSrc.includes("state.mode !== 'read' || !state.payload") &&
    appSrc.includes('normalizeBody(state.payload.m)') &&
    appSrc.includes('localStorage.setItem(READER_PREF_KEY') &&
    appSrc.includes("readerDialog.querySelectorAll('[data-reader-font]')"),
    '阅读模式逻辑应读取当前信件正文并把偏好只存本机');
  ok(appSrc.includes("readerDialog.addEventListener('close'") && appSrc.includes("$('#readerBtn')") &&
    appSrc.includes("'./?write=1&to=' + encodeURIComponent(from) + '&theme='"),
    '关闭阅读层应归还焦点，回信链接应预填收件人与主题');
  ok(appSrc.includes('「阅读模式」看大字'),
    '长文打开时应提示可以改用阅读模式');

  // 4) 隐私披露与禁词口径
  ok(privacy.includes('阅读偏好') && privacy.includes('shuxin-reader-prefs-v1') &&
    privacy.includes('字号、行距、纸色与正文字体偏好') && privacy.includes('不包含信件内容'),
    '隐私页应披露阅读偏好只存本机');
  ok(!/密码|密文|加密|解密|上锁/.test(privacy), '隐私页不得出现受测禁词');

  // 5) 预缓存与 E2E 覆盖
  ok(/\.\/js\/app\.js\?v=\d+/.test(swSrc) && /\.\/style\.css\?v=\d+/.test(swSrc),
    'Service Worker 仍应预缓存带版本号的主脚本与样式');
  ok(e2e.includes('阅读模式：打开长信') && e2e.includes('阅读模式：360px 窄屏') &&
    e2e.includes('阅读模式：需要口令打开的信件') && e2e.includes('shuxin-reader-prefs-v1'),
    'E2E 应覆盖阅读模式主流程、窄屏与加密信');
}

/* ---------- 第三十九轮：分享面板（v90 起设置平铺、密码入口低调、底部抽屉与系统分享） ---------- */
async function testRound39ShareLayers() {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const i18n = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  const e2e = readFileSync(new URL('../tests/e2e/share-layers.spec.mjs', import.meta.url), 'utf8');

  // 1) 生成前：有效期与打开次数直接平铺，不再折叠「更多设置」，也没有重复的摘要条
  const optsStart = html.indexOf('id="shareOpts"');
  const linkStart = html.indexOf('id="shareLink"');
  ok(optsStart > 0 && linkStart > optsStart, '分享面板应包含生成前与生成后两层');
  const optsHtml = html.slice(optsStart, linkStart);
  ok(optsHtml.includes('id="opts"') && optsHtml.includes('id="expTitle"') && optsHtml.includes('id="viewsTitle"') &&
    optsHtml.includes('id="makeLinkBtn"') && optsHtml.includes('id="againBtn"') && optsHtml.includes('id="editBtn"'),
    '生成前应直接展示有效期、打开次数与生成链接');
  ok(!optsHtml.includes('optsMoreToggle') && !optsHtml.includes('id="optsMore"') && !optsHtml.includes('optsSummary') &&
    !optsHtml.includes('more-toggle'),
    '生成前不再有「更多设置」折叠与摘要条');
  ok(optsHtml.indexOf('id="makeLinkBtn"') < optsHtml.indexOf('id="opts"') &&
    optsHtml.indexOf('id="opts"') < optsHtml.indexOf('id="passEntry"') &&
    optsHtml.indexOf('id="passEntry"') < optsHtml.indexOf('id="passBox" hidden'),
    '设置区紧跟在生成按钮后，密码入口收在设置区之后的角落小字里');
  // 密码入口之前的可见标签都不提「密码」，避免把密码入口做成显眼卖点
  const beforePassLabel = optsHtml.slice(0, optsHtml.indexOf('id="passEntry"')).replace(/<!--[\s\S]*?-->/g, '');
  ok(!/密码|更多设置|摘要/.test(beforePassLabel) &&
    optsHtml.includes('id="passToggle" type="button" aria-expanded="false" aria-controls="passBox"'),
    '可见文案不主动引导密码，密码入口保持默认收起');

  // 2) 生成后：复制/系统分享/二维码/卡片在前，管理入口与撤回直接平铺在下方，不再折叠
  const linkHtml = html.slice(linkStart, html.indexOf('<form class="lock"'));
  ok(linkHtml.includes('id="copyBtn"') && linkHtml.includes('id="sysShareBtn"') && linkHtml.includes('id="qrBtn"') &&
    linkHtml.includes('id="saveStatus"') && /id="manageBox"[^>]*\bhidden\b/.test(linkHtml) &&
    /id="manageBox"[^>]*aria-label="保存管理入口"/.test(linkHtml) &&
    linkHtml.includes('id="revokeBtn"'),
    '生成后应有复制、系统分享、二维码、保存状态、管理入口与撤回');
  ok(!linkHtml.includes('linkMoreToggle') && !linkHtml.includes('id="linkMore"'),
    '生成后不再折叠「更多设置」');
  ok(linkHtml.indexOf('id="copyBtn"') < linkHtml.indexOf('id="manageBox"') &&
    linkHtml.indexOf('id="qrBtn"') < linkHtml.indexOf('id="manageBox"') &&
    linkHtml.indexOf('id="manageBox"') < linkHtml.indexOf('id="revokeBtn"') &&
    linkHtml.indexOf('id="revokeBtn"') < linkHtml.indexOf('id="againBtn2"'),
    '管理入口与撤回直接显示在分享动作之后、再写/返回之前');
  ok(!html.includes('id="manageSaved"'), '已移除与保存状态重复的管理状态节点');

  // 3) 样式：平铺设置、分段选项、角落淡字密码入口、底部抽屉与触控尺寸
  ok(css.includes('.share .opts{') && css.includes('.share .opt-row .chip{') &&
    css.includes('.share .opt-row .chip.is-on{') && css.includes('.share-link .manage-box{') &&
    css.includes('.share-link-foot .pill{') && css.includes('.save-status{'),
    '样式应包含平铺设置、分段选项、管理入口与保存状态');
  ok(css.includes('@keyframes sheetUp') && css.includes('border-radius:22px 22px 0 0') &&
    css.includes('bottom:var(--kb-inset,0px)') && css.includes('padding:10px 12px max(14px,env(safe-area-inset-bottom))') &&
    css.includes('.share-primary #copyBtn{grid-column:1 / -1}') &&
    css.includes('.share-primary:not(:has(#sysShareBtn:not([hidden]))) #qrBtn{grid-column:1 / -1}'),
    '手机端应为贴底满宽抽屉并适配安全区与键盘');
  ok(css.includes('#shareOpts .pass-entry{align-self:flex-end') && css.includes('#shareOpts .pass-toggle{') &&
    css.includes('color:rgba(38,40,44,.28)') && css.includes('.share .opt-row .chip{height:44px}') &&
    css.includes('.share-link .manage-box .manage-actions .pill{height:44px}'),
    '密码入口应是角落里的低对比度小字，选项与管理按钮保持 44px 触控高度');
  ok(!css.includes('.more-toggle{') && css.includes('.share-opts .pass-entry') === false,
    '旧的折叠开关样式应清理');

  // 4) 交互：选项提示、系统分享、复制、密码收起时机，且不再有折叠脚本
  ok(!appSrc.includes('function updateOptsSummary()') && !appSrc.includes('function setShareMore(') &&
    !appSrc.includes('function collapseShareMore()') && !appSrc.includes('bindShareMore('),
    '前端不再有摘要与折叠逻辑');
  ok(appSrc.includes('function updateOptionHints()') && appSrc.includes('function updatePassTrigger()') &&
    appSrc.includes("$('#sysShareBtn').addEventListener('click'") && appSrc.includes('navigator.share({') &&
    appSrc.includes("shareNote.textContent = t('share.shared_note')") && !appSrc.includes('function copyLabel()'),
    '前端应保留选项提示、系统分享与独立复制逻辑');
  ok(appSrc.includes("document.addEventListener('click', e => {") &&
    appSrc.includes('避免底部抽屉里布局先收起') &&
    !appSrc.includes("document.addEventListener('pointerdown', e => {"),
    '密码区应在 click 阶段收起，避免展开密码后直接点生成按钮被布局变化吃掉');
  ok(appSrc.includes("const st = $('#saveStatus')") && !i18n.includes("'share.share_btn'"),
    '保存状态只保留一处提示，旧的分享按钮文案键已清理');

  // 5) E2E
  ok(e2e.includes('设置直接平铺') && e2e.includes('系统分享：支持 navigator.share') &&
    e2e.includes('手机底部抽屉：贴底满宽') && e2e.includes('passStyle.alpha'),
    'E2E 应覆盖平铺设置、密码入口低调、系统分享与底部抽屉');
}

/* ---------- 第四十轮：分享卡片（封面 + 称呼 + 链接二维码） ---------- */
async function testRound40ShareCard() {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const cardSrc = readFileSync(new URL('../public/js/sharecard.js', import.meta.url), 'utf8');
  const qrSrc = readFileSync(new URL('../public/js/qr.js', import.meta.url), 'utf8');
  const i18n = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const e2e = readFileSync(new URL('../tests/e2e/share-card.spec.mjs', import.meta.url), 'utf8');

  // 1) 卡片模块：本地 Canvas 绘制、固定 3:4 尺寸、二维码整数模块
  ok(cardSrc.includes('export const SHARE_CARD_W = 1080') && cardSrc.includes('export const SHARE_CARD_H = 1440') &&
    cardSrc.includes('export function renderShareCard(canvas, opts)') && cardSrc.includes("from './art.js?v=90'"),
    '分享卡片模块应导出固定 1080×1440 的渲染函数并复用封面像素画');
  ok(cardSrc.includes('Math.floor(boxSize / total)') && cardSrc.includes('imageSmoothingEnabled = false') &&
    !cardSrc.includes('payload') && !cardSrc.includes('letter.value'),
    '分享卡片应按整数模块画二维码，且不读取正文/信件载荷');
  ok(qrSrc.includes('export async function makeQrMatrix(text)') && qrSrc.includes('getModuleCount()'),
    '二维码模块应能返回矩阵供 Canvas 绘制');

  // 2) 首页结构：第一层按钮 + 互斥的预览区
  const linkStart = html.indexOf('id="shareLink"');
  const linkHtml = html.slice(linkStart, html.indexOf('<form class="lock"'));
  ok(linkHtml.includes('id="cardBtn"') && linkHtml.includes('aria-controls="shareCard"') &&
    linkHtml.includes('id="shareCard" hidden') && linkHtml.includes('id="shareCardCanvas" width="1080" height="1440"') &&
    linkHtml.includes('id="cardSave"') && linkHtml.includes('id="cardShare"'),
    '生成后第一层应有分享卡片入口与预览画布/保存/分享按钮');
  ok(linkHtml.indexOf('id="cardBtn"') < linkHtml.indexOf('id="manageBox"') &&
    linkHtml.indexOf('id="shareCard"') < linkHtml.indexOf('id="manageBox"'),
    '分享卡片属于高频动作，排在管理入口之前');

  // 3) 样式：按钮占整行、预览尺寸、手机触控高度、深色下用语义变量
  ok(css.includes('.share-primary #cardBtn{grid-column:1 / -1}') && css.includes('.share-card canvas{') &&
    css.includes('width:168px;height:224px') && css.includes('.share-card-actions .pill{height:44px}') &&
    css.includes('.share-card{') && css.includes('var(--surface-2)'),
    '分享卡片样式应占整行、有固定预览比例与 44px 触控按钮');

  // 4) 交互：生成、保存、系统分享图片、与二维码互斥、离开时清除画布、长链接降级不放卡片
  ok(appSrc.includes("import { makeQrSvg, makeQrMatrix } from './qr.js?v=90'") &&
    appSrc.includes("import { renderShareCard } from './sharecard.js?v=90'") &&
    appSrc.includes('async function drawShareCard()') && appSrc.includes('renderShareCard(canvas, {'),
    '前端应接入分享卡片渲染与二维码矩阵');
  ok(appSrc.includes("$('#cardBtn').addEventListener('click'") && appSrc.includes('cardBtn.hidden = !manage') &&
    appSrc.includes("$('#cardSave').addEventListener('click'") && appSrc.includes('canvasToPngBlob') &&
    appSrc.includes("$('#cardShare').addEventListener('click'") && appSrc.includes('navigator.share({ files: [file]'),
    '分享卡片应支持生成、保存 PNG 与系统分享图片，长链接降级时不提供');
  ok(appSrc.includes('cardBtnEl.setAttribute(\'aria-expanded\', \'false\'); cardBtnEl.disabled = false; cardBtnEl.hidden = true;') &&
    appSrc.includes("cardCanvas.getContext('2d').clearRect(0, 0, cardCanvas.width, cardCanvas.height)") &&
    appSrc.includes('cardBtnEl.disabled = true; cardBtnEl.setAttribute(\'aria-expanded\', \'false\');'),
    '离开分享或撤回后应收起卡片并擦掉画布上的旧链接');
  ok(appSrc.includes('分享卡片预览：带密码的信') && appSrc.includes('分享卡片预览：含封面、称呼与链接二维码'),
    '卡片预览应有可读的无障碍描述，带密码的信不暴露称呼');
  ok(i18n.includes("'share.card_shared'"), '分享卡片发出后的提示应有文案键');

  // 5) 预缓存与 E2E
  ok(swSrc.includes("'./js/sharecard.js?v=") && /\.\/js\/sharecard\.js\?v=\d+/.test(swSrc),
    'Service Worker 应预缓存分享卡片模块');
  ok(e2e.includes('分享卡片：生成预览') && e2e.includes('分享卡片：保存 PNG') &&
    e2e.includes('分享卡片：系统分享图片') && e2e.includes('分享卡片：带密码的信'),
    'E2E 应覆盖分享卡片预览、保存、系统分享图片与带密码的信');
}

/* ---------- 第四十一轮：漫游信息流（手机默认）/ 主题热门筛选 / 打开计数 ---------- */
async function testRound41RoamFeed() {
  const html = readFileSync(new URL('../public/roam.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/roam.css', import.meta.url), 'utf8');
  const roamSrc = readFileSync(new URL('../public/js/roam.js', import.meta.url), 'utf8');
  const workerSrc = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  const e2e = readFileSync(new URL('../tests/e2e/roam-feed.spec.mjs', import.meta.url), 'utf8');

  // 1) 页面结构：信息流容器、排序、主题筛选、翻页/重试与视图切换按钮
  ok(html.includes('id="feedView"') && html.includes('id="viewToggle"') &&
    html.includes('data-feed-sort="new"') && html.includes('data-feed-sort="hot"') &&
    html.includes('id="feedOwn"') && html.includes('id="feedMore"') && html.includes('id="feedRetry"') &&
    html.includes('id="feedMeta"') && html.includes('id="feedEmpty"') && html.includes('id="feedSentinel"'),
    '漫游页应提供信息流容器、排序、筛选与翻页/重试节点');
  for (const th of ['leaves', 'petals', 'ginkgo', 'maple', 'snow', 'wave']) {
    ok(html.includes('data-feed-theme="' + th + '"'), '信息流应有主题筛选：' + th);
  }
  ok(html.indexOf('id="feedView"') > html.indexOf('id="scene"') &&
    html.includes('id="mineBtn"') && html.includes('id="browseBtn"'),
    '信息流与场景节点并存，场景入口保留');

  // 2) 前端：默认视图、切换、请求参数、无限滚动与打开计数
  ok(roamSrc.includes("window.matchMedia('(max-width: 899px)').matches ? 'feed' : 'scene'") &&
    roamSrc.includes("params.get('scene') === '1'") && roamSrc.includes("params.get('view') === 'feed'") &&
    roamSrc.includes("params.get('planted')"),
    '手机默认信息流、桌面默认场景，且分享链接与强制参数优先');
  ok(roamSrc.includes('function setView(view, { updateUrl = false } = {})') &&
    roamSrc.includes('document.body.dataset.view = next') &&
    roamSrc.includes("currentView !== 'scene'") && roamSrc.includes('cancelAnimationFrame(rafId)'),
    '切换视图应更新 body 标记并暂停/恢复场景渲染');
  ok(roamSrc.includes('function feedUrl(cursor)') && roamSrc.includes('withViews=1') &&
    roamSrc.includes("feedState.sort === 'hot'") && roamSrc.includes('&theme=') &&
    roamSrc.includes('ids=') && roamSrc.includes('function reloadFeed()'),
    '信息流请求应支持主题、热门、按 id 回查我种的与游标翻页');
  ok(roamSrc.includes('new IntersectionObserver(') && roamSrc.includes('root: feedView') &&
    roamSrc.includes('function loadFeed(append = false)') && roamSrc.includes('feedState.error = true'),
    '滚到底部应自动翻页，失败进入可重试状态');
  ok(roamSrc.includes('function noteRoamView(l)') && roamSrc.includes("'/view'") &&
    roamSrc.includes('sessionStorage.getItem(VIEWED_KEY)') && roamSrc.includes('function syncFeedViews(id, views)'),
    '打开公开信时应上报打开次数并同步卡片上的阅读数');
  ok(roamSrc.includes('function dropFeedLetter(id)') && roamSrc.includes('function feedCardEl(l)') &&
    roamSrc.includes('feed-card-body') && roamSrc.includes('feed-mine'),
    '卡片应展示主题、称呼、正文摘录与「我种的」标记，删除后同步移除');

  // 3) 服务端：主题筛选、热门排序、打开计数与去重
  ok(workerSrc.includes("const ROAM_VIEWS_PREFIX = 'roamviews:'") &&
    workerSrc.includes('const ROAM_HOT_WINDOW = 120') &&
    workerSrc.includes('async function roamViewsOf(env, ids)') &&
    workerSrc.includes('async function countRoamView(env, id, req)'),
    '服务端应有打开次数存储、热门窗口与批量读取');
  ok(workerSrc.includes("const sortHot = (url && url.searchParams.get('sort')) === 'hot';") &&
    workerSrc.includes('const filter = theme ? (rec => rec.theme === theme) : null;') &&
    workerSrc.includes("return json({ letters, nextCursor: null, hot: true }, 200, { 'cache-control': 'no-store' });") &&
    workerSrc.includes('withRoamViews(env, page.letters)'),
    '公开列表应支持 theme 筛选、sort=hot 与 withViews 附带打开次数');
  ok(workerSrc.includes('/^\\/api\\/roam\\/letters\\/([a-z0-9]{6,16})\\/view\\/?$/') &&
    workerSrc.includes('roamViewSeen.set(seenKey, nowMs)') && workerSrc.includes('counted: false') &&
    workerSrc.includes("return json({ ok: true, counted: true, views: next }"),
    '打开计数接口应按 IP 每小时去重并返回 counted/views');

  // 4) 样式：场景隐藏、卡片布局、44px 触控与深色
  ok(css.includes('body[data-view="feed"] #scene') && css.includes('.feed{position:absolute;inset:0') &&
    css.includes('.feed-card{--accent:#4a7a3d') && css.includes('.feed-tab.is-on{') &&
    css.includes('@media (pointer:coarse)') && css.includes('.feed-tab,.feed-chip{min-height:44px}'),
    '信息流样式应含场景隐藏、卡片布局与 44px 触控');
  ok(css.includes('.feed-card{background:#1f2620') && css.includes('.feed-more{background:rgba(255,255,255,.09)') &&
    css.includes('.feed-own.is-on{background:rgba(240,205,133,.92)'),
    '信息流应有深色适配');

  // 5) E2E 覆盖
  ok(e2e.includes('手机默认信息流') && e2e.includes('信息流筛选：主题、热门与只看我种的') &&
    e2e.includes('信息流加载失败') && e2e.includes('信息流与场景切换') && e2e.includes('信息流接口'),
    'E2E 应覆盖信息流默认视图、筛选、失败重试、场景切换与接口');
}


/* ---------- 第四十二轮：分享设置平铺、密码入口弱化与摘要收敛 ---------- */
async function testRound42ShareFlat() {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const i18n = readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8');
  const e2e = readFileSync(new URL('../tests/e2e/share-layers.spec.mjs', import.meta.url), 'utf8');

  // 1) 结构：设置直接平铺，不再有「更多设置」折叠与摘要条；密码入口只是角落一行小字
  const optsHtml = html.slice(html.indexOf('id="shareOpts"'), html.indexOf('id="shareLink"'));
  ok(optsHtml.includes('id="opts"') && optsHtml.includes('data-exp="1d"') && optsHtml.includes('data-exp="7d"') &&
    optsHtml.includes('data-exp="30d"') && optsHtml.includes('data-views="0"') && optsHtml.includes('data-views="1"') &&
    optsHtml.includes('data-views="3"') && optsHtml.includes('data-views="5"'),
    '有效期与打开次数选项应直接铺在生成前的面板里');
  ok(!html.includes('optsMoreToggle') && !html.includes('linkMoreToggle') && !html.includes('id="optsMore"') &&
    !html.includes('id="linkMore"') && !html.includes('id="optsSummary"') && !html.includes('class="more-toggle"'),
    '折叠开关与摘要条应彻底移除');
  ok(optsHtml.includes('id="passEntry"') && optsHtml.includes('id="passToggle"') &&
    !/<p class="opt-title"[^>]*>[^<]*密码/.test(optsHtml) && !/<p class="share-risk"[^>]*>[^<]*密码/.test(optsHtml),
    '任何可见标签都不应把密码当成卖点');

  // 2) 生成后：管理入口与撤回直接平铺，不再收进折叠层
  const linkHtml = html.slice(html.indexOf('id="shareLink"'), html.indexOf('<form class="lock"'));
  ok(linkHtml.includes('id="manageBox"') && linkHtml.includes('id="revokeBtn"') &&
    linkHtml.indexOf('id="revokeBtn"') > linkHtml.indexOf('id="manageBox"') &&
    linkHtml.indexOf('id="againBtn2"') > linkHtml.indexOf('id="revokeBtn"'),
    '管理入口与撤回应直接显示在再写/返回之前');

  // 3) 样式：角落淡字密码入口、分段选项、平铺管理入口、删掉旧折叠样式
  ok(css.includes('#shareOpts .pass-entry{align-self:flex-end') && css.includes('color:rgba(38,40,44,.28)') &&
    css.includes('.share .opts{') && css.includes('.share .opt-row .chip{') &&
    !css.includes('.more-toggle{') && !css.includes('.share-more{') && !css.includes('.opts-summary{'),
    '密码入口应只是角落里的低对比度小字，旧折叠样式应清理');
  ok(css.includes('.share-link .manage-box{display:flex') && css.includes('.share-link-foot{display:flex') &&
    css.includes('.share-link .manage-box .manage-actions .pill{height:44px}') &&
    css.includes('.share-link-foot .pill{height:44px}'),
    '生成后的管理入口与撤回应平铺且保持 44px 触控高度');

  // 4) 交互：折叠脚本清理；普通链接摘要不再写「无需密码」；保存失败才展开管理提示
  ok(!appSrc.includes('function setShareMore(') && !appSrc.includes('function collapseShareMore(') &&
    !appSrc.includes('function updateOptsSummary()') && !appSrc.includes('bindShareMore('),
    '前端不应再保留折叠与摘要逻辑');
  ok(appSrc.includes("if (locked) parts.push(t('share.summary.locked'));") &&
    !i18n.includes('share.summary.unlocked') && !i18n.includes('无需密码'),
    '普通链接的生成后摘要不应再提密码');
  ok(appSrc.includes('manageHint.hidden = true') && appSrc.includes('hintEl.hidden = false') &&
    appSrc.includes("path: '/api/letters'") === false,
    '管理提示默认收起，只有本机保存失败时才展开');

  // 5) E2E：平铺设置、密码入口低对比度断言、管理入口直接可见
  ok(e2e.includes('设置直接平铺') && e2e.includes('passStyle.alpha') &&
    e2e.includes("expect(page.locator('#manageBox')).toBeVisible()") &&
    e2e.includes("toHaveCount(0)"),
    'E2E 应按平铺结构断言，并检查密码入口的低对比度与折叠节点已移除');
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
  ['后台认证', testAdminAuth],
  ['后台登录限流', testAdminLoginRateLimit],
  ['后台列表与详情', testAdminLettersAndDetail],
  ['后台撤回/风险/备注/审计', testAdminRevokeFlagNoteAudit],
  ['后台筛选与统计', testAdminFiltersAndStats],
  ['后台批量操作与导出', testAdminBatchAndExport],
  ['后台加固：审计/备注/清理', testAdminHardening],
  ['后台冷却与索引字段', testAdminCooldownAndIndex],
  ['旧信兼容与分页', testAdminLegacyAndPagination],
  ['后台 XSS 与泄露检查', testAdminXssAndLeak],
  ['后台审核筛选与备注模式', testAdminReviewedFilterAndNoteModes],
  ['预览隐私与打开上报限流', testPreviewPrivacyAndOpenLimit],
  ['第二轮加固：方法限制/请求体上限/状态筛选/登录限流', testRound2Hardening],
  ['第三轮打磨：照片白名单/加密字段/名称规范化/并发打开/稀疏分页/后台撤回', testRound3Polish],
  ['第四轮：Turnstile 人机验证（配置/校验/失败不计额/CSP）', testRound4Turnstile],
  ['第五轮：索引计数同步/缺键筛选/过期残片/表单与语义', testRound5IndexAndSemantics],
  ['第七轮：Durable Object 原子计数/照片结构/robots/草稿与 PWA', testRound7CountersDraftPwa],
  ['第八轮：数据一致性/Unicode/导出/会话/错误指标/补建进度', testRound8ConsistencyAndResilience],
  ['第九轮：受控随机树形/自定义主题/内页边框', testRound9TreePaperTheme],
  ['第十轮：审查第一梯队（会话/限次交付/IP/体积上限/清理队列/导出截断）', testRound10ReviewTier1],
  ['第十一轮：审查跟进（审计翻页/扫描上限标记/索引最近访问/元数据预算）', testRound11ReviewFollowups],
  ['第十二轮：体验报告（占位/字数遮挡/离开草稿/弹窗关闭/一言兜底/深色模式/主题名称/纵向节奏）', testRound12UxReview],
  ['第十三轮：运维健康/遥测/分类指标/照片与元数据加固/分享提示/缓存与按需加载', testRound13ReviewOps],
  ['第十四轮：仓库工程与 CI / 预览只读 / 扩容阈值 / 灾备演练', testRound14EngineeringAndDr],
  ['第十五轮：后台列表/导出 N+1 优化与多管理员角色', testRound15AdminPerfAndRoles],
  ['第十八轮：会话密钥/只读预览/Origin/DO 失败关闭/登录限流/定时清理/兜底', testRound18Hardening],
  ['第十九轮：复查回归修复（iOS字号/字体版本/resize补绘/撤回终态/SW兜底/regrow/引导可见性）', testRound19Regressions],
  ['第二十轮：信的漫游空间（入口/路由/复用叶片/接口兜底）', testRound20Roam],
  ['第二十一轮：漫游空间种树公开信（告知/接口/限频/敏感词/管理员删）', testRound21RoamPlant],
  ['第二十二轮：自查清单（审核/自删/TTL/上限/SEO/404/性能/a11y）', testRound22AuditChecklist],
  ['第二十三轮：漫游加载占位/草稿/遥测/精灵分帧', testRound23RoamPolish],
  ['第二十四轮：修复清单', testRound24FixList],
  ['第二十五轮：漫游我种过的树/本地状态隐私/弱网打开提示', testRound25RoamMineAndPrivacy],
  ['第二十六轮：漫游凭证一致性/DO 原子限流/单树分享/缓存与安全头/i18n 白名单', testRound26RoamConsistencyAndHardening],
  ['第二十七轮：漫游索引优先/pending 语义/回填脚本/列表口径', testRound27RoamIndexFirstAndPending],
  ['第二十八轮：长正文滚动不回滚/举报 DO 清理与名额释放/索引定时补建', testRound28ReviewFollowups],
  ['第二十九轮：cron 并发修复与悬空索引清理/E2E 临时状态目录', testRound29CronCleanupAndE2eState],
  ['第三十轮：日配额闹钟/DO 保留期清理/回查索引校验', testRound30QuotaAlarmAndRetention],
  ['第三十三轮：分享树按 id 回查/失效与分享提示/漫游并发读取', testRound33RoamShareOldLetters],
  ['第三十四轮：漫游列表游标分页与路边的信浏览面板', testRound34RoamBrowsePagination],
  ['第三十五轮：后台漫游公开信游标分页与服务端筛选', testRound35AdminRoamPagination],
  ['第三十六轮：本机我的信件盒与保存管理入口', testRound36LetterBox],
  ['第三十八轮：纯净阅读模式与阅读偏好', testRound38ReaderMode],
  ['第三十九轮：分享面板平铺设置、密码入口、底部抽屉与系统分享', testRound39ShareLayers],
  ['第四十轮：分享卡片（封面 + 称呼 + 链接二维码）', testRound40ShareCard],
  ['第四十一轮：漫游信息流（手机默认）/ 主题热门筛选 / 打开计数', testRound41RoamFeed],
  ['第四十二轮：分享设置平铺、密码入口弱化与摘要收敛', testRound42ShareFlat],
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
