/* 见信如树 — Cloudflare Worker
   信件存在 KV（gzip 压缩后的 JSON），短链 /s/:id 打开；
   可选密码走浏览器端 AES-GCM，服务端只保存密文；
   有效期、撤回、访问次数都在这里判断。
   管理员后台挂在 /admin，凭证来自 Worker Secret，不进入仓库与公开页面。 */

import { loginPage, adminPage } from './admin-page.js';

const ID_ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz';
// 只允许 1 / 7 / 30 天；“永久”已下线，旧信里 e 为空的记录仍按无过期时间兼容读取
const EXPIRES = { '1d': 86400, '7d': 604800, '30d': 2592000 };
const THEMES = new Set(['leaves', 'petals', 'ginkgo', 'maple', 'snow', 'wave']);
const MAX_PAYLOAD = 400000;      // UTF-8 字节数，约 400KB
const MAX_VIEWS = 99;            // "最多打开 N 次"的上限
const MAX_NAME = 14;             // 收件人 / 署名上限，与前端一致（按 NFC 规范化并去除不可见字符后计数）
const MAX_NAME_RAW = 64;         // 规范化前的原始名字上限，避免用组合字符/零宽字符放大请求
const MAX_BODY = 300;            // 正文上限，与前端一致
const MAX_PHOTO_BYTES = 160 * 1024; // 单张照片解码后的上限
const PHOTO_W = 120;             // 前端像素画固定尺寸
const PHOTO_H = 160;
const RATE_LIMIT = 15;           // 同一 IP 每小时最多创建 15 封
const OPEN_LIMIT = 30;           // 同一 IP 每分钟最多上报 30 次打开
const OPEN_WINDOW = 60;          // 打开上报限流窗口（秒）
const KEEP_AFTER_EXPIRY = 30 * 86400;
const BACKFILL_BUDGET_MS = 15000; // 旧信补索引单次运行时间预算，超过就停，等下次请求接着跑
const MAX_BATCH = 100;           // 单次批量操作上限
const EXPORT_MAX = 1000;         // 一次最多导出多少封
const ADMIN_EXPORT_COOLDOWN = 30; // 同一后台会话两次导出最短间隔（秒）
const ADMIN_BATCH_COOLDOWN = 5;   // 同一后台会话两次批量操作最短间隔（秒）
const HSTS = 'max-age=31536000; includeSubDomains';
const APP_VERSION = '90'; // 与 public/index.html 的 ?v= 保持一致，/api/health 与发版冒烟用

// 启动脚本已移到 js/boot.js，公开页不再需要 script-src 'unsafe-inline'
const PUBLIC_CSP =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com https://challenges.cloudflare.com; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; " +
  "connect-src 'self' https://cloudflareinsights.com https://challenges.cloudflare.com; " +
  "frame-src https://challenges.cloudflare.com; manifest-src 'self'; " +
  "worker-src 'self'; media-src 'self' blob:; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

/* 预览环境只读保护：wrangler versions upload 生成的 *.workers.dev 预览地址与显式
   PREVIEW_READONLY=1 环境一律禁止写接口，避免预览测试污染生产 KV 与后台数据。
   自定义域（生产）与本地 localhost / 127.0.0.1 不受影响。 */
const PRODUCTION_HOSTS = new Set(['caducous.indevs.in']);
function isPreviewHost(url, env) {
  if (env && String(env.PREVIEW_READONLY || '') === '1') return true;
  const host = String((url && url.hostname) || '').toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return false;
  if (PRODUCTION_HOSTS.has(host)) return false;
  return host.endsWith('.workers.dev');
}
function previewReadonlyResponse(req, env, url) {
  if (!req || req.method === 'GET' || req.method === 'HEAD') return null;
  if (!isPreviewHost(url, env)) return null;
  const p = String((url && url.pathname) || '');
  if (!(p === '/api' || p.startsWith('/api/') || p === '/admin/api' || p.startsWith('/admin/api/'))) return null;
  return json({
    error: 'preview_readonly',
    message: '预览环境只读：不会创建、撤回、清理或写入生产 KV。',
  }, 403, { 'x-shuxin-preview': 'readonly', 'cache-control': 'no-store' });
}

/* 管理员后台 */
const RISK_LEVELS = new Set(['none', 'low', 'medium', 'high']);
const ADMIN_COOKIE = 'shuxin_admin';
const ADMIN_SESSION_TTL = 3600;          // 后台会话 1 小时
const ADMIN_FAIL_LIMIT = 5;              // 同一 IP 连续输错 5 次
const ADMIN_FAIL_WINDOW = 900;           // 锁 15 分钟
const ADMIN_AUDIT_TTL = 180 * 86400;     // 审计日志保留 180 天
const MAX_NOTE = 1000;
const MAX_UA = 256;
const AUDIT_DETAIL_MAX = 160;
// 普通信件与加密信封各自只保存白名单字段，未知字段不会跟着写进 KV
const PLAIN_FIELDS = ['v', 't', 'to', 'from', 'm', 'p'];
const ENC_FIELDS = ['v', 'enc', 's', 'i', 'd'];
// 同一 isolate 内的并发创建先占位，缩小 KV 先读后写造成的并发窗口；
// 跨 isolate 仍受 KV 最终一致影响，后续可换 Durable Object 做原子计数。
const pendingCreates = new Map();
// 同一 isolate 内的并发打开上报也先占位：避免多个请求同时读到旧次数后一起放行，
// 把“只看一次”的信多算几次。跨 isolate 仍然是近似值。
const pendingOpens = new Map();
const MAX_SCAN_PAGES = 25; // 后台筛选每页最多扫描的索引段数
const METRIC_TTL = 14 * 86400; // 接口异常分类计数保留 14 天（仅诊断，KV 读改写为近似值）

/* ---------- 原子计数（Durable Object）----------
   COUNTERS 绑定存在时，创建限流与打开次数都交给 Durable Object：
   - create:<ip> 对象串行处理每小时创建额度的 reserve / release；
   - view:<id>  对象串行处理打开次数（含“只看一次”上限判断），跨 isolate 也不会多记。
   KV 里的 rl: / views: / 索引 metadata 继续写一份镜像给后台列表与旧环境兜底，
   但次数判断优先以 DO 为准；没有绑定时（本地/旧部署）仍走 KV + isolate 内占位。 */
function countersAvailable(env) {
  return !!(env && env.COUNTERS &&
    typeof env.COUNTERS.idFromName === 'function' && typeof env.COUNTERS.get === 'function');
}
async function counterCall(env, name, path, body) {
  const id = env.COUNTERS.idFromName(name);
  const stub = env.COUNTERS.get(id);
  /* DO 偶发卡住时不能拖住整个请求：3 秒超时按 counter_failed 走各调用方既有兜底，
     不自动重试（避免重复计数）。 */
  let timer = 0;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('counter_failed')), 3000); });
  try {
    const res = await Promise.race([stub.fetch('https://counters.internal' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }), timeout]);
    if (!res.ok) throw new Error('counter_failed');
    return await res.json();
  } finally { clearTimeout(timer); }
}
async function currentViews(env, id, kvViews, expiresAt = 0) {
  if (!countersAvailable(env)) return kvViews;
  try {
    const r = await counterCall(env, 'view:' + id, '/value', { base: kvViews, expiresAt });
    return Math.max(0, Number(r.views) || 0);
  } catch { return kvViews; }
}

/* 同一 Durable Object 只有一个闹钟：create / views / report 三类状态可能同时存在，
   每次都把它们的到期时间收集起来、只设置最早的一个，避免后写入的较晚到期时间覆盖更早的闹钟。 */
async function scheduleCounterAlarm(storage) {
  if (!storage || typeof storage.setAlarm !== 'function') return;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const due = [];
    const create = await storage.get('create');
    if (create) {
      const resetAt = Number(create.resetAt) > 0 ? Number(create.resetAt) : (Number(create.hour) + 1) * 3600;
      if (resetAt > nowSec) due.push(resetAt);
    }
    const views = await storage.get('views');
    if (views && Number(views.expiresAt) > nowSec) due.push(Number(views.expiresAt));
    const report = await storage.get('report');
    if (report && Number(report.expiresAt) > nowSec) due.push(Number(report.expiresAt));
    if (!due.length) return;
    await storage.setAlarm(Math.min(...due) * 1000 + 60000);
  } catch { /* ignore */ }
}

export class Counters {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.queue = Promise.resolve();
  }
  fetch(req) {
    // 同一对象内的请求排队执行，保证读改写严格串行
    const run = this.queue.then(() => this.handle(req));
    this.queue = run.then(() => { }, () => { });
    return run;
  }
  async alarm() {
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const storage = this.state.storage;
      const rec = await storage.get('create');
      if (rec) {
        const resetAt = Number(rec.resetAt) > 0 ? Number(rec.resetAt) : (Number(rec.hour) + 1) * 3600;
        if (resetAt <= nowSec) await storage.delete('create');
      }
      const views = await storage.get('views');
      if (views) {
        const exp = Number(views.expiresAt) || 0;
        if (exp && exp <= nowSec) await storage.delete('views');
      }
      const rep = await storage.get('report');
      if (rep) {
        const exp = Number(rep.expiresAt) || 0;
        if (exp && exp <= nowSec) await storage.delete('report');
      }
      // 一次闹钟可能同时清掉多个到期记录；剩余记录里最早的到期时间重新设成下一个闹钟
      await scheduleCounterAlarm(storage);
    } catch { /* ignore */ }
  }
  async handle(req) {
    const reply = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
    let body = {};
    try { body = await req.json(); } catch { body = {}; }
    const url = new URL(req.url);
    const storage = this.state.storage;
    const nowSec = Math.floor(Date.now() / 1000);

    if (url.pathname === '/create/reserve') {
      const hour = Number.isFinite(Number(body.hour)) ? Math.floor(Number(body.hour)) : Math.floor(nowSec / 3600);
      // 可选 resetAt（Unix 秒）：按自然日计数的对象（roam-global:<day>）需要它来设定真正的重置时间；
      // 不传时退回按小时窗口计算（(hour + 1) * 3600）
      const resetRaw = Number(body.resetAt);
      const resetAt = Number.isFinite(resetRaw) && resetRaw > nowSec
        ? Math.floor(resetRaw)
        : (hour + 1) * 3600;
      const limit = Math.max(1, Math.floor(Number(body.limit) || RATE_LIMIT));
      let rec = await storage.get('create');
      const recReset = rec
        ? (Number(rec.resetAt) > 0 ? Number(rec.resetAt) : (Number(rec.hour) + 1) * 3600)
        : 0;
      if (!rec || Number(rec.hour) !== hour || recReset !== resetAt) rec = { hour, n: 0, resetAt };
      const used = Math.max(0, Number(rec.n) || 0);
      if (used >= limit) {
        return reply({ ok: false, used, limit, retryAfter: Math.max(1, resetAt - nowSec) });
      }
      rec.n = used + 1;
      rec.resetAt = resetAt;
      await storage.put('create', rec);
      // 到期后再等 60 秒清掉记录，DO storage 不会随运行时间无限保留
      await scheduleCounterAlarm(storage);
      return reply({ ok: true, used: rec.n, limit });
    }
    if (url.pathname === '/create/release') {
      const hour = Number.isFinite(Number(body.hour)) ? Math.floor(Number(body.hour)) : Math.floor(nowSec / 3600);
      let rec = await storage.get('create');
      if (rec && Number(rec.hour) === hour && Number(rec.n) > 0) {
        rec.n = Number(rec.n) - 1;
        await storage.put('create', rec);
        return reply({ ok: true, used: rec.n });
      }
      return reply({ ok: true, used: rec ? Number(rec.n) || 0 : 0 });
    }
    if (url.pathname === '/id/reserve') {
      // 由同一个 Durable Object 串行发号并记下已发放的 ID，跨 isolate 并发创建也不会撞号。
      // 记录保留在 DO storage 中（成功发号即占位，写失败留下空号无害），避免回收后重发。
      // 信件最长有效期 30 天 + 过期保留 30 天，已发号记录保留 90 天后每天顺带清理一批，
      // 避免 DO storage 随累计发信量无限增长；清理失败不影响发号。
      try {
        const lastPrune = Number(await storage.get('idPruneAt')) || 0;
        if (nowSec - lastPrune >= 86400) {
          await storage.put('idPruneAt', nowSec);
          if (typeof storage.list === 'function') {
            const cutoff = nowSec - 90 * 86400;
            for (let round = 0; round < 5; round++) {
              const listed = await storage.list({ prefix: 'id:', limit: 200 });
              let removed = 0;
              if (listed && typeof listed[Symbol.iterator] === 'function') {
                for (const [k, v] of listed) {
                  if (Number(v) > 0 && Number(v) < cutoff) {
                    await storage.delete(k);
                    removed++;
                  }
                }
              }
              if (!removed) break;
            }
          }
        }
      } catch { /* ignore */ }
      for (let i = 0; i < 12; i++) {
        const cand = randomId(8);
        const key = 'id:' + cand;
        if (await storage.get(key)) continue;
        await storage.put(key, nowSec);
        return reply({ ok: true, id: cand });
      }
      return reply({ ok: false, error: 'id_failed' }, 500);
    }
    if (url.pathname === '/ping') {
      // 健康探针：只确认对象可响应，不读写存储，不产生额外持久化数据
      return reply({ ok: true, time: nowSec });
    }
    if (url.pathname === '/value') {
      const base = Math.max(0, Math.floor(Number(body.base) || 0));
      const expRaw = Number(body.expiresAt);
      const reqExp = Number.isFinite(expRaw) && expRaw > 0 ? Math.floor(expRaw) : 0;
      let rec = await storage.get('views');
      // 清理已经到期的计数记录（闹钟延迟时由读取顺手兜底）
      if (rec && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= nowSec) {
        await storage.delete('views');
        rec = undefined;
      }
      const prevExp = Number(rec && rec.expiresAt) || 0;
      const expiresAt = reqExp > 0 ? reqExp : prevExp;
      const views = Math.max(Number(rec && rec.v) || 0, base);
      // 已超过保留期：返回计数但不再落盘
      if (reqExp > 0 && reqExp <= nowSec) {
        if (rec) await storage.delete('views');
        return reply({ ok: true, views });
      }
      // 没记录且 views 为 0 时不落盘，避免仅预览/读取就为每封信创建一个空 DO 记录；
      // 读取路径也要带上 expiresAt，否则重建出来的记录没有到期时间、永远清不掉
      if (views > 0 && (!rec || Number(rec.v) !== views || expiresAt !== prevExp)) {
        const nextRec = { v: views };
        if (expiresAt > 0) nextRec.expiresAt = expiresAt;
        await storage.put('views', nextRec);
        await scheduleCounterAlarm(storage);
      }
      return reply({ ok: true, views });
    }
    if (url.pathname === '/purge') {
      // 信件物理清理时一并清掉 DO 里的计数状态，避免对象存储残留
      try { await storage.delete('views'); } catch { /* ignore */ }
      try { await storage.delete('create'); } catch { /* ignore */ }
      try { await storage.delete('report'); } catch { /* ignore */ }
      try { if (typeof storage.deleteAlarm === 'function') await storage.deleteAlarm(); } catch { /* ignore */ }
      return reply({ ok: true });
    }
    if (url.pathname === '/open') {
      const base = Math.max(0, Math.floor(Number(body.base) || 0));
      const maxRaw = body.max == null ? null : Number(body.max);
      const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : null;
      const expRaw = Number(body.expiresAt);
      const expiresAt = Number.isFinite(expRaw) && expRaw > 0 ? Math.floor(expRaw) : 0;
      const rec = await storage.get('views');
      const views = Math.max(Number(rec && rec.v) || 0, base);
      if (max && views >= max) return reply({ ok: false, limit: true, views, maxViews: max });
      const next = views + 1;
      const keepExp = expiresAt || Number(rec && rec.expiresAt) || 0;
      const nextRec = { v: next };
      if (keepExp > 0) nextRec.expiresAt = keepExp;
      await storage.put('views', nextRec);
      await scheduleCounterAlarm(storage);
      return reply({ ok: true, views: next, maxViews: max });
    }
    if (url.pathname === '/login/begin') {
      // 管理员登录失败计数：每次尝试先在对象内串行占位，跨 isolate 并发也不会同时读到旧次数。
      // 成功登录后调用 /login/reset 清零；同一锁定窗口只标一次 first，避免审计被刷爆。
      const limit = Math.max(1, Math.floor(Number(body.limit) || 5));
      const windowSec = Math.max(60, Math.floor(Number(body.window) || 900));
      let rec = await storage.get('login');
      if (!rec || nowSec >= Number(rec.until || 0)) rec = { n: 0, until: 0, logged: false };
      if (Number(rec.n) >= limit) {
        const first = !rec.logged;
        if (first) { rec.logged = true; await storage.put('login', rec); }
        return reply({ limited: true, wait: Math.max(1, Number(rec.until) - nowSec), n: Number(rec.n), first });
      }
      rec.n = Number(rec.n || 0) + 1;
      rec.until = nowSec + windowSec;
      rec.logged = false;
      await storage.put('login', rec);
      return reply({ limited: false, n: rec.n, limit });
    }
    if (url.pathname === '/login/reset') {
      try { await storage.delete('login'); } catch { /* ignore */ }
      return reply({ ok: true });
    }
    if (url.pathname === '/report') {
      // 单封公开信的举报计数与同 IP 去重：对象内串行执行，跨 isolate 并发不会丢计数。
      // 状态保留 retention 秒（默认 180 天），到期由闹钟清理，避免举报计数与 IP 哈希长期滞留。
      const ipHash = typeof body.ipHash === 'string' ? body.ipHash.slice(0, 96) : '';
      const dedupeSec = Math.max(60, Math.floor(Number(body.dedupe) || 86400));
      const retentionRaw = Number(body.retention);
      const retention = Number.isFinite(retentionRaw) && retentionRaw >= 3600
        ? Math.floor(retentionRaw)
        : 180 * 86400;
      let rec = await storage.get('report');
      if (!rec || typeof rec !== 'object') rec = { count: 0, seen: {} };
      if (Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= nowSec) rec = { count: 0, seen: {} };
      const count0 = Math.max(0, Number(rec.count) || 0);
      const seen = (rec.seen && typeof rec.seen === 'object' && !Array.isArray(rec.seen)) ? rec.seen : {};
      for (const [k, exp] of Object.entries(seen)) {
        if (Number(exp) <= nowSec) delete seen[k];
      }
      const prevExp = Number(rec.expiresAt) || 0;
      if (ipHash && Number(seen[ipHash]) > nowSec) {
        const expiresAt = prevExp > nowSec ? prevExp : nowSec + retention;
        await storage.put('report', { count: count0, seen, expiresAt });
        await scheduleCounterAlarm(storage);
        return reply({ ok: true, already: true, count: count0, expiresAt });
      }
      if (ipHash) seen[ipHash] = nowSec + dedupeSec;
      const count = count0 + 1;
      const expiresAt = nowSec + retention;
      await storage.put('report', { count, seen, expiresAt });
      await scheduleCounterAlarm(storage);
      return reply({ ok: true, already: false, count, expiresAt });
    }
    return reply({ ok: false, error: 'not_found' }, 404);
  }
}

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'strict-transport-security': HSTS,
    'cross-origin-opener-policy': 'same-origin',
    ...extra,
  },
});

const ADMIN_HEADERS = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': HSTS,
  'cross-origin-opener-policy': 'same-origin',
};

const methodNotAllowed = () => new Response('Method Not Allowed', {
  status: 405,
  headers: {
    'content-type': 'text/plain; charset=utf-8',
    allow: 'GET, HEAD',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'strict-transport-security': HSTS,
    'cross-origin-opener-policy': 'same-origin',
  },
});

const adminJson = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    ...ADMIN_HEADERS,
    ...extra,
  },
});

/* ---------- 人机验证（Cloudflare Turnstile）----------
   站点同时在 Worker 变量/Secret 里配置 TURNSTILE_SITE_KEY 与 TURNSTILE_SECRET 时启用：
   前端在生成链接前渲染 Turnstile 小卡片，创建接口用 siteverify 校验 token。
   两者任一缺失就视为未启用（本地开发、测试与降级场景直接跳过）。 */
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'create_letter';

function turnstileStatus(env) {
  const siteKey = typeof env.TURNSTILE_SITE_KEY === 'string' ? env.TURNSTILE_SITE_KEY.trim() : '';
  const secret = typeof env.TURNSTILE_SECRET === 'string' ? env.TURNSTILE_SECRET.trim() : '';
  return {
    enabled: !!(siteKey && secret),
    siteKey: !!siteKey,
    secret: !!secret,
    partial: !!(!!siteKey !== !!secret),
  };
}
function turnstileSettings(env) {
  const st = turnstileStatus(env);
  if (!st.enabled) return null;
  return {
    siteKey: typeof env.TURNSTILE_SITE_KEY === 'string' ? env.TURNSTILE_SITE_KEY.trim() : '',
    secret: typeof env.TURNSTILE_SECRET === 'string' ? env.TURNSTILE_SECRET.trim() : '',
  };
}

async function verifyTurnstile(env, token, ip) {
  const conf = turnstileSettings(env);
  if (!conf) return { ok: true, skipped: true };
  if (typeof token !== 'string' || !token.trim()) return { ok: false, error: 'turnstile_required' };
  token = token.trim();
  if (token.length > 4096) return { ok: false, error: 'turnstile_failed' };
  const form = new FormData();
  form.set('secret', conf.secret);
  form.set('response', token);
  if (ip && ip !== 'local') form.set('remoteip', ip);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const url = typeof env.TURNSTILE_VERIFY_URL === 'string' && env.TURNSTILE_VERIFY_URL
      ? env.TURNSTILE_VERIFY_URL
      : TURNSTILE_VERIFY_URL;
    const res = await fetch(url, { method: 'POST', body: form, signal: ac.signal });
    if (!res.ok) return { ok: false, error: 'turnstile_unavailable' };
    let data = null;
    try { data = await res.json(); } catch { return { ok: false, error: 'turnstile_failed' }; }
    if (!data || data.success !== true) return { ok: false, error: 'turnstile_failed' };
    // 只接受专门用于“创建信件”的 token，防止别处拿到的 token 混用
    if (data.action && data.action !== TURNSTILE_ACTION) return { ok: false, error: 'turnstile_failed' };
    return { ok: true };
  } catch {
    return { ok: false, error: 'turnstile_unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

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

const hmacKeyCache = new Map();
function hashSecret(env) {
  const v = env && ((env.IP_HASH_SECRET && String(env.IP_HASH_SECRET)) ||
    (env.ADMIN_SESSION_SECRET && String(env.ADMIN_SESSION_SECRET)) ||
    (env.ADMIN_PASSWORD_HASH && String(env.ADMIN_PASSWORD_HASH)));
  // 本地开发/测试没有配置任何 Secret 时退回到固定占位串，仅用于本地；
  // 线上部署必须配置管理员 Secret，此时 IP/UA 一律使用真实密钥做带用途分离的 HMAC。
  return v || 'shuxin-local-dev-only';
}
async function purposeHash(env, purpose, value) {
  const secret = hashSecret(env);
  let key = hmacKeyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    if (hmacKeyCache.size > 8) hmacKeyCache.clear();
    hmacKeyCache.set(secret, key);
  }
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(purpose) + ':' + String(value == null ? '' : value)));
  return [...new Uint8Array(mac)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function requestIpKey(env, req, purpose) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  return purposeHash(env, purpose, ip);
}

/* ---------- 接口异常分类计数（诊断用，近似） ----------
   创建失败、限流、Turnstile 失败、照片格式拒绝、无效请求等按天写入
   metric:err:<YYYY-MM-DD>:<类别.错误码>，保留 14 天，后台总览展示当日摘要。
   KV 读改写不是原子的，只用于发现刷量/爬虫/兼容性异常，不作为计费或风控唯一依据。 */
function bumpErrorMetric(env, ctx, code) {
  if (!env || !env.LETTERS || typeof code !== 'string') return;
  const safe = code.toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 64);
  if (!safe) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = 'metric:err:' + day + ':' + safe;
  const task = (async () => {
    try {
      const n = Number(await env.LETTERS.get(key)) || 0;
      await env.LETTERS.put(key, String(n + 1), { expirationTtl: METRIC_TTL });
    } catch { /* ignore */ }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') {
    try { ctx.waitUntil(task); } catch { /* ignore */ }
  }
}

/* 读取某前缀下的按天分类计数（接口异常、客户端上报共用，近似诊断值） */
async function readMetricPrefix(env, prefix) {
  const out = {};
  try {
    let cursor;
    for (let page = 0; page < 5; page++) {
      const r = await env.LETTERS.list({ prefix, limit: 1000, cursor });
      const ks = (r && r.keys) || [];
      for (const k of ks) {
        const code = k.name.slice(prefix.length);
        if (!code) continue;
        const n = Number(await env.LETTERS.get(k.name)) || 0;
        if (n > 0) out[code] = n;
      }
      if (!r || r.list_complete || !r.cursor) break;
      cursor = r.cursor;
    }
  } catch { /* ignore */ }
  return out;
}

/* 客户端错误聚合上报：只接受短代码 + 次数，不含任何正文/链接/个人信息。
   KV 写入为近似计数，按 IP 每分钟限 30 次、单次最多 12 个代码，只用于诊断。 */
const CLIENT_METRIC_CODES = /^[a-z][a-z0-9_]{1,31}$/;
async function clientTelemetry(req, env, ctx) {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return json({ error: 'too_large' }, 413);
  const body = parsed.body;
  if (!body || typeof body !== 'object' || !Array.isArray(body.events)) return json({ error: 'bad_request' }, 400);
  if (body.events.length > 12) return json({ error: 'too_many' }, 413);
  const ip = await requestIpKey(env, req, 'telemetry-ip');
  const minute = Math.floor(Date.now() / 60000);
  const rlKey = 'rl:tel:' + ip + ':' + minute;
  let hits = 0;
  try {
    hits = Number(await env.LETTERS.get(rlKey)) || 0;
    if (hits >= 30) return json({ ok: true, limited: true });
    await env.LETTERS.put(rlKey, String(hits + 1), { expirationTtl: 120 });
  } catch { /* ignore */ }
  const counts = new Map();
  for (const item of body.events) {
    const code = item && typeof item.code === 'string' ? item.code.toLowerCase() : '';
    if (!CLIENT_METRIC_CODES.test(code)) continue;
    const n = Math.max(1, Math.min(10, Math.floor(Number(item.n) || 1)));
    counts.set(code, Math.min(10, (counts.get(code) || 0) + n));
  }
  const day = new Date().toISOString().slice(0, 10);
  /* 指标写入移出响应路径（waitUntil）：遥测只是诊断，不该让上报请求等 KV 读改写。
     限流判定仍同步完成，语义不变；写入偶发丢失可接受（本就是近似计数）。 */
  const writes = Promise.all([...counts].map(async ([code, n]) => {
    const key = 'metric:client:' + day + ':' + code;
    try {
      const cur = Number(await env.LETTERS.get(key)) || 0;
      await env.LETTERS.put(key, String(Math.min(99999, cur + n)), { expirationTtl: METRIC_TTL });
    } catch { /* ignore */ }
  }));
  if (ctx && typeof ctx.waitUntil === 'function') {
    try { ctx.waitUntil(writes); } catch { await writes; }
  } else await writes;
  return json({ ok: true });
}

function bufToB64u(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uToBytes(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* 长度固定时逐字符异或，避免比较耗时泄露前缀 */
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* 管理密钥只以 SHA-256 存储，比较时走固定时间比较，避免提前返回泄露前缀 */
async function ownerMatches(key, stored) {
  if (typeof key !== 'string' || typeof stored !== 'string') return false;
  return timingSafeEqual(await sha256hex(key), stored.toLowerCase());
}

async function gzip(str) {
  const stream = new Blob([new TextEncoder().encode(str)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function gunzipText(buf) {
  const stream = new Response(buf).body.pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

/* 按字节上限读取请求体：即使没有 Content-Length（chunked 上传），
   也不会把超大 JSON 整个读进内存再判断。超限时返回 { tooLarge: true }。 */
async function readJsonCapped(req, maxBytes) {
  if (!req.body) return { body: await readJson(req) };
  try {
    const reader = req.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return { body: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { body: null };
  }
}

/* 所有接口统一用带上限的读取：防止未认证或低权限接口被超大 JSON 拖垮 */
async function readBody(req, maxBytes) {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true, body: null };
  const r = await readJsonCapped(req, maxBytes);
  if (r.tooLarge) return { tooLarge: true, body: null };
  return { tooLarge: false, body: r.body };
}

function b64ToBytes(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ---------- 照片结构校验 ----------
   前端已经把照片处理成 120×160 的像素画；服务端仍不信任文件头里写的尺寸：
   - PNG：逐块校验 CRC，拼接所有 IDAT 用 DecompressionStream 真实解压，
     检查解压后的扫描线字节数、每行 filter 类型与 IHDR 完全一致，拒绝伪造头/截断块；
   - JPEG：按段走到 SOF 取尺寸，要求有 SOS 与 EOI，段长度不得越界；
   - WebP：校验 RIFF 总长度与各 chunk 边界，支持 VP8X / VP8 / VP8L 三种头。
   Worker 运行时没有图片编码器，不做重采样；后台展示照片时按白名单 MIME + nosniff 返回。 */
let crcTable = null;
function crc32(u8, start, end) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const u32be = (u8, i) => ((u8[i] << 24) | (u8[i + 1] << 16) | (u8[i + 2] << 8) | u8[i + 3]) >>> 0;
const u32le = (u8, i) => (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) >>> 0;
const chunkType = (u8, i) => String.fromCharCode(u8[i], u8[i + 1], u8[i + 2], u8[i + 3]);

async function inspectPng(u8) {
  if (u8.length < 33) return null;
  if (u8[0] !== 0x89 || u8[1] !== 0x50 || u8[2] !== 0x4e || u8[3] !== 0x47 ||
      u8[4] !== 0x0d || u8[5] !== 0x0a || u8[6] !== 0x1a || u8[7] !== 0x0a) return null;
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let sawIHDR = false, sawIDAT = false, sawIEND = false, idatTotal = 0;
  const idats = [];
  while (off + 12 <= u8.length) {
    const len = u32be(u8, off);
    const type = chunkType(u8, off + 4);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (!/^[A-Za-z]{4}$/.test(type) || dataEnd + 4 > u8.length) return null;
    if (crc32(u8, off + 4, dataEnd) !== u32be(u8, dataEnd)) return null;
    if (!sawIHDR) {
      if (type !== 'IHDR' || len !== 13) return null;
      w = u32be(u8, dataStart);
      h = u32be(u8, dataStart + 4);
      bitDepth = u8[dataStart + 8];
      colorType = u8[dataStart + 9];
      if (u8[dataStart + 10] !== 0 || u8[dataStart + 11] !== 0) return null;
      interlace = u8[dataStart + 12];
      if (!w || !h || !(bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16)) return null;
      if (!(colorType === 0 || colorType === 2 || colorType === 3 || colorType === 4 || colorType === 6)) return null;
      // 只接受非隔行 PNG：前端 canvas 输出与像素画都是非隔行，降低解析歧义
      if (interlace !== 0) return null;
      sawIHDR = true;
    } else if (type === 'IDAT') {
      if (len) {
        idats.push(u8.subarray(dataStart, dataEnd));
        idatTotal += len;
      }
      sawIDAT = true;
    } else if (type === 'IEND') {
      if (len !== 0) return null;
      sawIEND = true;
      off = dataEnd + 4;
      break;
    }
    off = dataEnd + 4;
  }
  if (!sawIHDR || !sawIDAT || !sawIEND) return null;
  if (typeof DecompressionStream === 'function') {
    const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
    const rowBytes = Math.ceil(w * channels * bitDepth / 8);
    const expected = h * (1 + rowBytes);
    if (expected <= 0 || expected > 4 * 1024 * 1024) return null;
    const merged = new Uint8Array(idatTotal);
    let at = 0;
    for (const part of idats) { merged.set(part, at); at += part.length; }
    try {
      const stream = new Blob([merged]).stream().pipeThrough(new DecompressionStream('deflate'));
      const raw = new Uint8Array(await new Response(stream).arrayBuffer());
      if (raw.length !== expected) return null;
      // 每行第一个字节是 filter 类型，只能是 0..4
      for (let y = 0; y < h; y++) if (raw[y * (1 + rowBytes)] > 4) return null;
    } catch { return null; }
  }
  return { w, h };
}

function inspectJpeg(u8) {
  if (u8.length < 4 || u8[0] !== 0xff || u8[1] !== 0xd8) return null;
  let i = 2, dims = null, sawSOS = false, sawEOI = false;
  const isSof = m => (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) ||
    (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf);
  while (i < u8.length) {
    if (u8[i] !== 0xff) return null;
    while (i < u8.length && u8[i] === 0xff) i++;
    if (i >= u8.length) return null;
    const marker = u8[i++];
    if (marker === 0x00) return null;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) { sawEOI = true; break; }
    if (i + 1 >= u8.length) return null;
    const segLen = (u8[i] << 8) | u8[i + 1];
    if (segLen < 2 || i + segLen > u8.length) return null;
    if (isSof(marker)) {
      if (segLen < 8) return null;
      if (u8[i + 2] !== 8) return null; // 只接受 8 位精度
      const h = (u8[i + 3] << 8) | u8[i + 4];
      const w = (u8[i + 5] << 8) | u8[i + 6];
      const comps = u8[i + 7];
      if (!w || !h || comps < 1 || comps > 4 || segLen < 8 + comps * 3) return null;
      if (w !== PHOTO_W || h !== PHOTO_H) return null;
      dims = { w, h };
    }
    i += segLen;
    if (marker === 0xda) {
      if (segLen < 6) return null;
      sawSOS = true;
      // 熵编码数据：跳过 FF00 填充与 RSTn，遇到下一个段或 EOI 回到外层
      while (i < u8.length) {
        if (u8[i] !== 0xff) { i++; continue; }
        let j = i + 1;
        while (j < u8.length && u8[j] === 0xff) j++;
        if (j >= u8.length) return null;
        const m = u8[j];
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) { i = j + 1; continue; }
        if (m === 0xd9) { sawEOI = true; i = j + 1; break; }
        i = j - 1;
        break;
      }
      if (sawEOI) break;
    }
  }
  if (!dims || !sawSOS || !sawEOI) return null;
  // EOI 之后只允许极少量 0 填充（部分编码器会补一个 0x00），拒绝把其他数据藏在尾部
  if (u8.length - i > 2) return null;
  for (let k = i; k < u8.length; k++) if (u8[k] !== 0) return null;
  return dims;
}

/* WebP 容器与码流头校验（Worker 运行时没有可用的图片解码器，无法完整熵解码）：
   - 严格匹配 RIFF 总长度、chunk 边界、奇数长度填充与结尾，不允许未知 chunk、动图；
   - VP8（有损）：校验关键帧标记、版本、首分区大小在 chunk 范围内、起始码、尺寸等于 120×160；
   - VP8L（无损）：校验签名 0x2f、版本 0、尺寸等于 120×160，且至少带 1 字节熵编码数据；
   - VP8X：禁止保留位/动画位，画布尺寸必须与码流尺寸一致，且不超过 120×160 像素预算；
   - ALPH 只允许配合 VP8 使用一次；元数据 chunk 体积上限 64KB。 */
export function inspectWebp(u8) {
  if (u8.length < 30) return null;
  if (chunkType(u8, 0) !== 'RIFF' || chunkType(u8, 8) !== 'WEBP') return null;
  const riffSize = u32le(u8, 4);
  if (riffSize + 8 !== u8.length) return null;
  let off = 12, dims = null, canvas = null, chunks = 0, imageChunks = 0;
  let seenImage = false, seenAlpha = false;
  while (off + 8 <= u8.length) {
    const fourcc = chunkType(u8, off);
    const size = u32le(u8, off + 4);
    const dataStart = off + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > u8.length || dataEnd < dataStart) return null;
    if (!/^[A-Za-z0-9 ]{4}$/.test(fourcc)) return null;
    if (fourcc === 'VP8X') {
      // VP8X 必须是第一个 chunk，只能出现一次
      if (seenImage || seenAlpha || canvas || chunks !== 0 || off !== 12 || size < 10) return null;
      const flags = u8[dataStart];
      if (flags & 0xc1) return null; // 保留位必须为 0
      if (flags & 0x02) return null; // 不接受动画 WebP
      const w = 1 + (u8[dataStart + 4] | (u8[dataStart + 5] << 8) | (u8[dataStart + 6] << 16));
      const h = 1 + (u8[dataStart + 7] | (u8[dataStart + 8] << 8) | (u8[dataStart + 9] << 16));
      if (!w || !h || w > PHOTO_W || h > PHOTO_H) return null;
      canvas = { w, h };
    } else if (fourcc === 'ALPH') {
      if (seenImage || seenAlpha || size < 1 || !canvas) return null;
      seenAlpha = true;
    } else if (fourcc === 'VP8 ') {
      if (seenImage || size < 10) return null;
      const tag = u8[dataStart] | (u8[dataStart + 1] << 8) | (u8[dataStart + 2] << 16);
      if (tag & 1) return null; // 必须是关键帧
      if (((tag >> 1) & 7) > 3) return null;
      const firstPart = (tag >> 5) & 0x7ffff;
      if (firstPart < 1 || firstPart > size - 10) return null;
      if (u8[dataStart + 3] !== 0x9d || u8[dataStart + 4] !== 0x01 || u8[dataStart + 5] !== 0x2a) return null;
      const w = (u8[dataStart + 6] | (u8[dataStart + 7] << 8)) & 0x3fff;
      const h = (u8[dataStart + 8] | (u8[dataStart + 9] << 8)) & 0x3fff;
      if (!w || !h || w > PHOTO_W || h > PHOTO_H) return null;
      if (!dims) dims = { w, h };
      imageChunks++;
      seenImage = true;
    } else if (fourcc === 'VP8L') {
      if (seenImage || size < 6 || u8[dataStart] !== 0x2f) return null;
      const bits = u32le(u8, dataStart + 1);
      if ((bits >>> 29) !== 0) return null; // 版本必须是 0
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      if (!w || !h || w > PHOTO_W || h > PHOTO_H) return null;
      if (!dims) dims = { w, h };
      imageChunks++;
      seenImage = true;
    } else if (fourcc === 'ICCP' || fourcc === 'EXIF' || fourcc === 'XMP ') {
      // 元数据 chunk 只在扩展格式（有 VP8X）里允许，且限制大小避免把照片当任意存储
      if (!canvas || size > 64 * 1024) return null;
    } else {
      return null;
    }
    chunks++;
    if (size & 1) {
      if (dataEnd >= u8.length || u8[dataEnd] !== 0) return null;
      off = dataEnd + 1;
    } else {
      off = dataEnd;
    }
  }
  if (!dims || !imageChunks || off !== u8.length) return null;
  if (canvas && (canvas.w !== dims.w || canvas.h !== dims.h)) return null;
  if (seenAlpha && !canvas) return null;
  return dims;
}

async function validatePhoto(p) {
  if (typeof p !== 'string') return false;
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(p);
  if (!m) return false;
  const b64 = m[2];
  if (b64.length % 4 === 1) return false;
  if (Math.floor(b64.length * 3 / 4) > MAX_PHOTO_BYTES) return false;
  let bytes;
  try { bytes = b64ToBytes(b64); } catch { return false; }
  if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) return false;
  const kind = m[1];
  const size = kind === 'png' ? await inspectPng(bytes) : kind === 'jpeg' ? inspectJpeg(bytes) : inspectWebp(bytes);
  return !!(size && size.w === PHOTO_W && size.h === PHOTO_H);
}

/* 写入前先确认这是一封能打开的信：
   普通信件要有非空正文，加密信件要有完整的密文信封，
   主题、字段长度、照片格式与尺寸也一并校验，别存进去一条打不开的记录。
   长度上限与前端一致：收件人/署名 14 字，正文 300 字，照片 120×160 像素画。 */
async function validatePayload(payload, enc, onPhotoReject, details) {
  const setReason = r => { if (details && typeof details === 'object') details.reason = r; };
  let data;
  try { data = JSON.parse(payload); } catch { return 'bad_payload'; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'bad_payload';

  if (enc) {
    if (data.enc !== 1) return 'bad_payload';
    if (data.v !== undefined && data.v !== 1) return 'bad_payload';
    if (typeof data.s !== 'string' || typeof data.i !== 'string' || typeof data.d !== 'string') return 'bad_payload';
    if (!data.s || !data.i || !data.d) return 'bad_payload';
    if (data.s.length > 128 || data.i.length > 128 || data.d.length > MAX_PAYLOAD) return 'bad_payload';
    if (!/^[A-Za-z0-9_-]+$/.test(data.s) || !/^[A-Za-z0-9_-]+$/.test(data.i) || !/^[A-Za-z0-9_-]+$/.test(data.d)) {
      return 'bad_payload';
    }
    // 再解码校验一遍：盐 16 字节、IV 12 字节、密文至少含 16 字节 GCM tag 且不超过 payload 上限
    let sBytes, iBytes, dBytes;
    try {
      sBytes = b64uToBytes(data.s);
      iBytes = b64uToBytes(data.i);
      dBytes = b64uToBytes(data.d);
    } catch {
      return 'bad_payload';
    }
    if (sBytes.length !== 16 || iBytes.length !== 12) return 'bad_payload';
    if (dBytes.length < 16 || dBytes.length > MAX_PAYLOAD) return 'bad_payload';
    return null;
  }

  // 正文先按 NFC + 去除不可见格式字符再计长度、再写入，避免零宽字符/组合字符占额度或放大长链接
  if (typeof data.m !== 'string') return 'bad_payload';
  const cleanBody = normalizeBody(data.m);
  if (!cleanBody.trim()) return 'bad_payload';
  if ([...cleanBody].length > MAX_BODY) { setReason('body'); return 'bad_payload'; }
  if (data.t !== undefined && (typeof data.t !== 'string' || !THEMES.has(data.t))) return 'bad_payload';
  if (data.to !== undefined && !validName(data.to)) return 'bad_payload';
  if (data.from !== undefined && !validName(data.from)) return 'bad_payload';
  if (data.p && !(await validatePhoto(data.p))) {
    setReason('photo');
    if (typeof onPhotoReject === 'function') { try { onPhotoReject(); } catch { /* ignore */ } }
    return 'bad_payload';
  }
  return null;
}

/* Unicode 规范化与不可见字符过滤：
   - 统一 NFC，避免组合字符/同形写法进入名字、筛选与后台展示；
   - 去掉零宽、双向控制、变体选择符等不可见格式字符（\p{Cf}、FE00-FE0F 等），
     防止伪装昵称、筛选混乱，也避免正文里的不可见字符放大大数据链接；
   - 正文保留换行与制表符，名字额外拒绝换行/制表符等控制字符。 */
const INVISIBLE_FORMAT_RE = /[\p{Cf}\u034F\u180E\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const BODY_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
function normalizeBody(v) {
  return String(v == null ? '' : v).normalize('NFC')
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(BODY_CTRL_RE, '');
}
function normalizeName(v) {
  return normalizeBody(v).replace(/[\t\r\n]+/g, ' ').trim().replace(/\s+/g, ' ');
}
function normalizeSnippet(v) {
  return normalizeBody(v).replace(/\s+/g, ' ').trim();
}

/* 通过校验后再按白名单重新序列化，把多余字段挡在 KV 之外 */
function canonicalPayload(payload, enc) {
  const d = JSON.parse(payload);
  const out = {};
  for (const k of (enc ? ENC_FIELDS : PLAIN_FIELDS)) {
    if (d[k] !== undefined) out[k] = d[k];
  }
  // 收件人 / 署名 / 正文在服务端也统一 NFC、去除不可见字符并折叠空白，绕过前端直写也保持同一口径
  if (!enc) {
    if (typeof out.to === 'string') out.to = normalizeName(out.to);
    if (typeof out.from === 'string') out.from = normalizeName(out.from);
    if (typeof out.m === 'string') out.m = normalizeBody(out.m);
  }
  return JSON.stringify(out);
}

/* 收件人 / 署名只允许普通文本：不接收换行、制表符等控制字符；
   规范化后不超过 14 字，原始长度也不超过 64，防止不可见字符刷长度。 */
function validName(v) {
  if (typeof v !== 'string' || v.length > MAX_NAME_RAW) return false;
  if (/[\u0000-\u001F\u007F-\u009F]/.test(v)) return false;
  return [...normalizeName(v)].length <= MAX_NAME;
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* /s 页要的只是标题和摘要，所以单独存一份很小的 meta:<id>：
   list() 是最终一致、还可能慢半拍，读单个 key 稳得多，也不用把正文拉下来。 */
async function metaOf(env, id) {
  const brief = await env.LETTERS.get('meta:' + id);
  if (brief) {
    try { return JSON.parse(brief); } catch { /* ignore */ }
  }
  // 早期创建的信没有 meta:<id>，退回 KV 元数据（会顺带读正文，只发生在旧链接上）
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  return got.metadata || null;
}

/* ---------- 后台元数据与索引 ----------
   admin:meta:<id>   完整后台记录（风险、备注、哈希等）
   admin:idx:<倒序时间>:<id>   列表索引；key 字典序升序 = 创建时间倒序，
                      KV 原生 cursor 直接可用，不用一次拉全量 */
function indexKey(createdAt, id) {
  const inv = String(9999999999 - (Number(createdAt) || 0)).padStart(10, '0');
  return 'admin:idx:' + inv + ':' + id;
}

function indexMeta(rec) {
  return {
    i: rec.id,
    c: rec.createdAt || 0,
    e: rec.expiresAt == null ? null : rec.expiresAt,
    m: rec.maxViews == null ? null : rec.maxViews,
    x: rec.locked ? 1 : 0,
    t: rec.theme || 'leaves',
    // 自定义上传照片的信件在后台主题列显示“自定义”，同时保留原主题用于内页/树色
    p: rec.customTheme ? 1 : 0,
    to: rec.locked ? '' : normalizeName(rec.to || ''),
    f: rec.locked ? '' : normalizeName(rec.from || ''),
    r: rec.revoked ? 1 : 0,
    risk: rec.risk || 'none',
    rv: rec.reviewedAt || 0,
    // 打开次数与最近访问时间也放进索引 metadata：后台按“次数用完”筛选、列表和导出
    // 先用这里的同步值，旧索引没有 v 号时才回退读 views 键，减少逐封 KV 读取。
    v: Number(rec.viewCount) || 0,
    a: Number(rec.lastAccessAt) || 0,
    s: rec.locked ? '' : normalizeSnippet(rec.snippet || ''),
    // 后台列表/导出展示所需的备注与时间戳也放进索引 metadata，
    // 这样列表与导出不用逐封 GET admin:meta:<id>（旧索引缺这些字段时仍回退读取）。
    n: typeof rec.adminNote === 'string' ? rec.adminNote : '',
    fa: Number(rec.flaggedAt) || 0,
    ua: Number(rec.updatedAt) || 0,
  };
}

function defaultAdminMeta(id, letterMeta, brief) {
  const lm = letterMeta || {};
  const locked = !!lm.x;
  return {
    id,
    createdAt: lm.c || 0,
    expiresAt: lm.e == null ? null : lm.e,
    revoked: !!lm.r,
    locked,
    theme: lm.t || (brief && brief.t) || 'leaves',
    customTheme: false,
    to: locked ? '' : normalizeName(lm.to || (brief && brief.to) || ''),
    from: locked ? '' : normalizeName(lm.f || (brief && brief.f) || ''),
    snippet: locked ? '' : normalizeSnippet(lm.s || (brief && brief.s) || ''),
    viewCount: 0,
    maxViews: lm.m == null ? null : lm.m,
    risk: 'none',
    adminNote: '',
    flaggedAt: null,
    updatedAt: null,
    lastAccessAt: null,
    ipHash: null,
    userAgentHash: null,
    createdAtIso: lm.c ? new Date(lm.c * 1000).toISOString() : null,
    reviewedAt: null,
  };
}

/* Cloudflare KV 单条 metadata 上限 1024 字节；索引只放列表所需的短字段，
   超限时优先裁摘要、再清空收件人/署名，保证写入不会因 metadata 过大失败。 */
const KV_META_LIMIT = 1024;
/* metadata 超预算策略（明确落地，不依赖 KV 兜底报错）：
   1. 先按比例截断摘要 s；
   2. 仍超出则清空收件人 to / 署名 f；
   3. 仍超出则丢弃摘要 s；
   4. 若固定字段本身仍超过 1024 字节（理论不会发生），直接抛错拒绝这次写入，绝不写入超限 metadata。 */
export function fitIndexMeta(rec) {
  const meta = indexMeta(rec);
  const enc = new TextEncoder();
  const sizeOf = m => enc.encode(JSON.stringify(m)).length;
  if (sizeOf(meta) <= KV_META_LIMIT) return meta;
  const slim = { ...meta };
  const trimField = (field) => {
    if (typeof slim[field] !== 'string' || !slim[field]) return;
    let chars = Array.from(slim[field]);
    while (chars.length > 0 && sizeOf(slim) > KV_META_LIMIT) {
      chars = chars.slice(0, Math.floor(chars.length * 0.7));
      slim[field] = chars.join('');
      if (chars.length <= 1) break;
    }
  };
  trimField('s');
  trimField('n');
  if (sizeOf(slim) > KV_META_LIMIT) { slim.to = ''; slim.f = ''; }
  if (sizeOf(slim) > KV_META_LIMIT) slim.s = '';
  if (sizeOf(slim) > KV_META_LIMIT) slim.n = '';
  if (sizeOf(slim) > KV_META_LIMIT) throw new Error('index_meta_overflow');
  return slim;
}

async function saveAdminMeta(env, id, rec, keepOpts) {
  const meta = fitIndexMeta(rec);
  const keep = keepOpts || {};
  await Promise.all([
    env.LETTERS.put('admin:meta:' + id, JSON.stringify(rec), keep),
    env.LETTERS.put(indexKey(rec.createdAt, id), '', { metadata: meta, ...keep }),
  ]);
}

/* 读后台记录；旧信没有 admin:meta 时用 letter metadata + meta:<id> 兜底，不报错 */
async function getAdminMeta(env, id, letterMeta) {
  const raw = await env.LETTERS.get('admin:meta:' + id);
  if (raw) {
    try {
      const rec = JSON.parse(raw);
      if (rec && typeof rec === 'object') return normalizeAdminMeta(rec, id);
    } catch { /* ignore */ }
  }
  let lm = letterMeta;
  if (lm === undefined) {
    const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
    if (!got.value) return null;
    lm = got.metadata || {};
  }
  if (!lm) return null;
  let brief = null;
  const briefRaw = await env.LETTERS.get('meta:' + id);
  if (briefRaw) { try { brief = JSON.parse(briefRaw); } catch { /* ignore */ } }
  return defaultAdminMeta(id, lm, brief);
}

function normalizeAdminMeta(rec, id) {
  const out = {
    id: rec.id || id,
    createdAt: Number(rec.createdAt) || 0,
    expiresAt: rec.expiresAt == null ? null : Number(rec.expiresAt),
    revoked: !!rec.revoked,
    locked: !!rec.locked,
    theme: typeof rec.theme === 'string' && rec.theme ? rec.theme : 'leaves',
    customTheme: !!rec.customTheme,
    to: rec.locked ? '' : normalizeName(typeof rec.to === 'string' ? rec.to : ''),
    from: rec.locked ? '' : normalizeName(typeof rec.from === 'string' ? rec.from : ''),
    snippet: rec.locked ? '' : normalizeSnippet(typeof rec.snippet === 'string' ? rec.snippet : ''),
    viewCount: Number(rec.viewCount) || 0,
    maxViews: rec.maxViews == null ? null : Number(rec.maxViews),
    risk: RISK_LEVELS.has(rec.risk) ? rec.risk : 'none',
    adminNote: typeof rec.adminNote === 'string' ? rec.adminNote : '',
    flaggedAt: rec.flaggedAt == null ? null : Number(rec.flaggedAt),
    updatedAt: rec.updatedAt == null ? null : Number(rec.updatedAt),
    lastAccessAt: rec.lastAccessAt == null ? null : Number(rec.lastAccessAt),
    ipHash: typeof rec.ipHash === 'string' ? rec.ipHash : null,
    userAgentHash: typeof rec.userAgentHash === 'string' ? rec.userAgentHash : null,
    createdAtIso: rec.createdAtIso || (rec.createdAt ? new Date(Number(rec.createdAt) * 1000).toISOString() : null),
    reviewedAt: rec.reviewedAt == null ? null : Number(rec.reviewedAt),
  };
  return out;
}

/* 旧记录补建时判断这封信是否带自定义照片：只读载荷，不读取/不返回正文 */
async function letterHasPhoto(env, id) {
  try {
    const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
    if (!got.value || (got.metadata && got.metadata.x)) return false;
    const d = JSON.parse(await gunzipText(got.value));
    return !!(d && typeof d.p === 'string' && d.p);
  } catch { return false; }
}

function keepFor(rec) {
  if (rec.revoked) return { expiration: Math.floor(Date.now() / 1000) + KEEP_AFTER_EXPIRY };
  return rec.expiresAt ? { expiration: rec.expiresAt + KEEP_AFTER_EXPIRY } : {};
}

/* 旧信补建后台索引：不在后台请求里同步跑，交给 ctx.waitUntil 分片跑，
   单次超过时间预算就保存 cursor 等下一次请求接着补，旧信再多也不会把请求拖超时。
   admin:booted 兼容旧标记；admin:backfill 记录进度供前端显示“索引正在生成”。 */
const BACKFILL_META_KEY = 'admin:backfill';
const BACKFILL_LOCK_KEY = 'admin:backfill:lock';
const BACKFILL_STATE_TTL = 7 * 86400;
const ADMIN_META_KEYS = ['id', 'createdAt', 'expiresAt', 'revoked', 'locked', 'theme', 'customTheme', 'to', 'from', 'snippet',
  'viewCount', 'maxViews', 'risk', 'adminNote', 'flaggedAt', 'updatedAt', 'lastAccessAt',
  'ipHash', 'userAgentHash', 'createdAtIso', 'reviewedAt'];
const INDEX_META_KEYS = ['i', 'c', 'e', 'm', 'x', 't', 'p', 'to', 'f', 'r', 'risk', 'rv', 'v', 'a', 's', 'n', 'fa', 'ua'];

function indexMetaComplete(m) {
  return !!(m && typeof m === 'object' && INDEX_META_KEYS.every(k => Object.prototype.hasOwnProperty.call(m, k)));
}
function adminMetaComplete(rec) {
  return !!(rec && typeof rec === 'object' && ADMIN_META_KEYS.every(k => Object.prototype.hasOwnProperty.call(rec, k)));
}

function backfillStatusFrom(booted, st) {
  const row = st && typeof st === 'object' ? st : {};
  const totalRaw = row.total;
  const total = totalRaw != null && Number.isFinite(Number(totalRaw)) ? Math.max(0, Number(totalRaw)) : null;
  const scanned = Math.max(0, Number(row.scanned) || 0);
  const stage = booted ? 'done' : (typeof row.stage === 'string' && row.stage ? row.stage : 'queued');
  return {
    indexing: !booted,
    done: !!booted,
    stage,
    scanned,
    total,
    remaining: total == null ? null : Math.max(0, total - scanned),
    startedAt: Number(row.startedAt) || null,
    updatedAt: Number(row.updatedAt) || null,
  };
}

async function backfillStatus(env) {
  const booted = await env.LETTERS.get('admin:booted');
  let st = null;
  try {
    const raw = await env.LETTERS.get(BACKFILL_META_KEY);
    if (raw) st = JSON.parse(raw);
  } catch { /* ignore */ }
  return backfillStatusFrom(booted, st);
}

async function saveBackfillState(env, st) {
  st.updatedAt = Math.floor(Date.now() / 1000);
  await env.LETTERS.put(BACKFILL_META_KEY, JSON.stringify(st), { expirationTtl: BACKFILL_STATE_TTL });
}

/* 旧信补建/校验后台索引：不在后台请求里同步跑，交给 ctx.waitUntil 分片跑，
   先统计总数（阶段 counting，可续跑），再逐页补索引或修复缺字段记录（阶段 scanning），
   单次超过时间预算就保存 cursor 与进度等下一次请求接着跑。 */
async function runBackfill(env) {
  if (await env.LETTERS.get('admin:booted')) return 0;
  try {
    if (await env.LETTERS.get(BACKFILL_LOCK_KEY)) return 0;
    await env.LETTERS.put(BACKFILL_LOCK_KEY, String(Date.now()), { expirationTtl: 60 });
  } catch { return 0; }

  const startedMs = Date.now();
  const now = Math.floor(startedMs / 1000);
  let state = {};
  try {
    const raw = await env.LETTERS.get(BACKFILL_META_KEY);
    if (raw) state = JSON.parse(raw) || {};
  } catch { state = {}; }
  state.startedAt = state.startedAt || now;
  state.scanned = Math.max(0, Number(state.scanned) || 0);
  state.repaired = Math.max(0, Number(state.repaired) || 0);

  try {
    // 阶段一：统计所有形如 letter:<id> 的键，给“补建中 X / Y”提供分母（可断点续数）
    if (state.total == null) {
      state.stage = 'counting';
      state.counted = Math.max(0, Number(state.counted) || 0);
      await saveBackfillState(env, state);
      while (true) {
        const res = await env.LETTERS.list({ prefix: 'letter:', limit: 1000, cursor: state.countCursor || undefined });
        const keys = (res && res.keys) || [];
        for (const k of keys) {
          const id = k.name.slice('letter:'.length);
          if (/^[a-z0-9]{6,16}$/.test(id)) state.counted++;
        }
        const nextCursor = res && res.cursor;
        if (!res || res.list_complete || !nextCursor) {
          state.total = state.counted;
          state.countCursor = null;
          state.stage = 'scanning';
          await saveBackfillState(env, state);
          break;
        }
        state.countCursor = nextCursor;
        await saveBackfillState(env, state);
        if (Date.now() - startedMs > BACKFILL_BUDGET_MS) return 0;
      }
    }

    // 阶段二：逐页补索引，并校验已有 admin:meta 字段完整性和索引 metadata 完整性
    state.stage = 'scanning';
    let cursor = state.cursor || undefined;
    let finished = false;
    while (true) {
      const res = await env.LETTERS.list({ prefix: 'letter:', limit: 100, cursor });
      const keys = (res && res.keys) || [];
      for (const k of keys) {
        const id = k.name.slice('letter:'.length);
        if (!/^[a-z0-9]{6,16}$/.test(id)) continue;
        state.scanned++;
        const existingRaw = await env.LETTERS.get('admin:meta:' + id);
        let rawObj = null, existing = null;
        if (existingRaw) {
          try {
            rawObj = JSON.parse(existingRaw);
            if (rawObj && typeof rawObj === 'object') existing = normalizeAdminMeta(rawObj, id);
          } catch { /* ignore */ }
        }
        if (existing) {
          // 旧记录没有 customTheme 字段时，读取一次载荷确认是否上传过自定义照片
          if (rawObj && !Object.prototype.hasOwnProperty.call(rawObj, 'customTheme')) {
            existing.customTheme = await letterHasPhoto(env, id);
          }
          // 核对索引 metadata 是否缺少字段；旧记录字段不全时用规范化后的默认值重建
          let idxOk = false;
          try {
            const ig = await env.LETTERS.getWithMetadata(indexKey(existing.createdAt, id));
            const im = ig && ig.metadata;
            idxOk = !!(im && indexMetaComplete(im) && im.i === id);
          } catch { /* ignore */ }
          if (!rawObj || !adminMetaComplete(rawObj) || !idxOk) {
            existing.viewCount = Number(await env.LETTERS.get('views:' + id)) || existing.viewCount || 0;
            await saveAdminMeta(env, id, existing, keepFor(existing));
            state.repaired++;
          }
        } else {
          const rec = await getAdminMeta(env, id, k.metadata || null);
          if (!rec) continue;
          rec.customTheme = await letterHasPhoto(env, id);
          rec.viewCount = Number(await env.LETTERS.get('views:' + id)) || 0;
          await saveAdminMeta(env, id, rec, keepFor(rec));
        }
      }
      const nextCursor = res && res.cursor;
      if (!res || res.list_complete || !nextCursor) {
        finished = true;
        state.cursor = null;
        state.stage = 'done';
        break;
      }
      state.cursor = nextCursor;
      await saveBackfillState(env, state);
      if (Date.now() - startedMs > BACKFILL_BUDGET_MS) {
        state.stage = 'paused';
        await saveBackfillState(env, state);
        break;
      }
      cursor = nextCursor;
    }
    if (finished) {
      if (state.total != null) state.scanned = Math.min(state.scanned, state.total);
      state.done = true;
      state.stage = 'done';
      await Promise.all([
        env.LETTERS.put('admin:booted', '1'),
        saveBackfillState(env, state),
      ]);
    } else {
      await saveBackfillState(env, state);
    }
  } finally {
    try { await env.LETTERS.delete(BACKFILL_LOCK_KEY); } catch { /* ignore */ }
  }
  return state.scanned;
}

async function ensureAdminBoot(env, ctx) {
  const done = await env.LETTERS.get('admin:booted');
  if (done) return false;
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(runBackfill(env).catch(() => 0));
  }
  return true;
}

async function startAdminBackfill(env, ctx) {
  const now = Math.floor(Date.now() / 1000);
  await env.LETTERS.delete('admin:booted');
  await env.LETTERS.put(BACKFILL_META_KEY, JSON.stringify({
    cursor: null, scanCursor: null, countCursor: null,
    scanned: 0, counted: 0, repaired: 0, total: null,
    stage: 'queued', done: false, startedAt: now, updatedAt: now,
  }), { expirationTtl: BACKFILL_STATE_TTL });
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(runBackfill(env).catch(() => 0));
  }
  return true;
}

/* 旧信在普通撤回 / 管理员撤回时同步状态，列表才不会过期 */
async function syncAdminRevoked(env, id, letterMeta, keepExp) {
  const rec = await getAdminMeta(env, id, letterMeta);
  if (!rec) return;
  const next = { ...rec, revoked: true, updatedAt: Math.floor(Date.now() / 1000) };
  await saveAdminMeta(env, id, next, { expiration: keepExp });
}

/* 分配 8 位信件 ID：优先由 Durable Object 单例串行发号（跨 isolate 严格不重号），
   没有 DO 绑定时退回 KV 预检 + 多次重试（极端并发下仍可能被覆盖，配置 DO 后消除）。 */
async function allocateLetterId(env) {
  if (countersAvailable(env)) {
    try {
      const r = await counterCall(env, 'ids', '/id/reserve', {});
      if (r && r.ok && typeof r.id === 'string' && /^[a-z0-9]{8}$/.test(r.id)) return r.id;
    } catch { /* ignore */ }
  }
  for (let i = 0; i < 12; i++) {
    const cand = randomId(8);
    if (!(await env.LETTERS.get('letter:' + cand))) return cand;
  }
  return '';
}

/* ---------- 创建 ---------- */
async function createLetter(req, env, ctx) {
  // 所有创建失败都按分类计数（诊断用，写入失败不影响正常响应）
  // payloadExtra 用于在错误码之外补充结构化的原因，前端据此给出更具体的修改建议；旧客户端忽略它即可
  const fail = (code, status = 400, extra = {}, payloadExtra = null) => {
    bumpErrorMetric(env, ctx, 'create.' + code);
    return json(payloadExtra ? { error: code, ...payloadExtra } : { error: code }, status, extra);
  };
  // 声明的请求体已经超过上限时不必解析 JSON，直接按过大处理
  const bodyLimit = MAX_PAYLOAD + 16384;
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > bodyLimit) return fail('too_large', 413, {}, { reason: 'request' });
  const capped = await readJsonCapped(req, bodyLimit);
  if (capped.tooLarge) return fail('too_large', 413, {}, { reason: 'request' });
  const body = capped.body;
  if (!body || typeof body.payload !== 'string' || !body.payload) return fail('bad_request', 400);

  // 先按字符数挡一次（UTF-8 的字节数只会更多），再按真实字节数算
  if (body.payload.length > MAX_PAYLOAD) return fail('too_large', 413, {}, { reason: 'payload' });
  if (new TextEncoder().encode(body.payload).length > MAX_PAYLOAD) return fail('too_large', 413, {}, { reason: 'payload' });

  const enc = body.enc ? 1 : 0;
  let photoRejected = false;
  const badDetails = {};
  const bad = await validatePayload(body.payload, enc, () => {
    photoRejected = true;
    bumpErrorMetric(env, ctx, 'create.photo_rejected');
  }, badDetails);
  if (bad) {
    if (photoRejected) return json({ error: bad, reason: 'photo' }, 400);
    return fail(bad, 400, {}, badDetails.reason ? { reason: badDetails.reason } : null);
  }
  const cleanPayload = canonicalPayload(body.payload, enc);

  // 有效期只认白名单：不认识的值（包括已下线的 never）直接拒绝
  const expKey = body.expires === undefined ? '30d' : body.expires;
  if (typeof expKey !== 'string' || !Object.prototype.hasOwnProperty.call(EXPIRES, expKey)) {
    return fail('bad_expires', 400);
  }

  const theme = body.theme === undefined ? 'leaves' : body.theme;
  if (typeof theme !== 'string' || !THEMES.has(theme)) return fail('bad_theme', 400);

  let maxViews = null;
  if (body.maxViews !== undefined && body.maxViews !== null && body.maxViews !== 0) {
    const n = Number(body.maxViews);
    if (!Number.isInteger(n) || n < 1 || n > MAX_VIEWS) return fail('bad_max_views', 400);
    maxViews = n;
  }

  // 轻量限流：同一 IP 每小时最多创建若干封，挡一下脚本刷。
  // IP 不落原始值：统一做带用途分离的 HMAC 后再进 KV key / DO 对象名。
  const ipRaw = req.headers.get('cf-connecting-ip') || 'local';
  const ip = await purposeHash(env, 'create-ip', ipRaw);
  const bucket = 'rl:' + ip + ':' + new Date().toISOString().slice(0, 13);
  const limit = Number(env.RATE_LIMIT) || RATE_LIMIT;
  const nowSec = Math.floor(Date.now() / 1000);
  const hour = Math.floor(nowSec / 3600);
  const hourRetry = () => String(Math.max(1, (hour + 1) * 3600 - Math.floor(Date.now() / 1000)));
  // 只读预检：明显超限的请求直接 429，省一次人机验证往返
  const usedBefore = Number(await env.LETTERS.get(bucket)) || 0;
  if (!countersAvailable(env) && usedBefore + (pendingCreates.get(ip) || 0) >= limit) {
    return fail('rate_limited', 429, { 'retry-after': hourRetry() });
  }
  if (countersAvailable(env) && usedBefore >= limit) {
    return fail('rate_limited', 429, { 'retry-after': hourRetry() });
  }
  // 人机验证：配置了 Turnstile 时必须先通过 siteverify，失败不占用创建额度。
  if (turnstileSettings(env)) {
    const tsToken = typeof body.turnstileToken === 'string' && body.turnstileToken
      ? body.turnstileToken
      : (req.headers.get('cf-turnstile-response') || '');
    const turnstile = await verifyTurnstile(env, tsToken, ipRaw);
    if (!turnstile.ok) {
      if (turnstile.error === 'turnstile_unavailable') {
        return fail('turnstile_unavailable', 503, { 'retry-after': '5' });
      }
      return fail(turnstile.error, 403);
    }
  }
  // 通过人机验证后才占用创建额度。配置了 COUNTERS 时交给 Durable Object 原子占位；
  // 没有绑定或 DO 异常时退回 KV 读改写 + isolate 内 pendingCreates 占位（近似）。
  let counterReserved = false;
  let pendingSlot = false;
  let fallbackCount = 0;
  let created = false;
  const hasCounters = countersAvailable(env);
  if (hasCounters) {
    let r;
    try {
      r = await counterCall(env, 'create:' + ip, '/create/reserve', { hour, limit });
    } catch {
      // Durable Object 异常时失败关闭，不再退回 KV/本地占位导致可能多放行
      return fail('internal', 503);
    }
    if (!r.ok) {
      return fail('rate_limited', 429, { 'retry-after': String(r.retryAfter || Math.max(1, (hour + 1) * 3600 - Math.floor(Date.now() / 1000))) });
    }
    counterReserved = true;
    try { await env.LETTERS.put(bucket, String(Number(r.used) || 1), { expirationTtl: 3600 * 2 }); } catch { /* ignore */ }
  } else {
    // 未绑定 DO 的本地/旧部署：重新读一次额度后同步占位：到这里到 pendingCreates.set 之间不能有 await
    const used = Number(await env.LETTERS.get(bucket)) || 0;
    const pending = pendingCreates.get(ip) || 0;
    if (used + pending >= limit) {
      return fail('rate_limited', 429, { 'retry-after': hourRetry() });
    }
    pendingCreates.set(ip, pending + 1);
    pendingSlot = true;
    fallbackCount = used + pending + 1;
  }
  try {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + EXPIRES[expKey];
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
  let to = '', from = '', snippet = '', hasPhoto = false;
  if (!enc) {
    try {
      const d = JSON.parse(cleanPayload);
      to = Array.from(normalizeName(d.to || '')).slice(0, MAX_NAME).join('');
      from = Array.from(normalizeName(d.from || '')).slice(0, MAX_NAME).join('');
      snippet = Array.from(normalizeSnippet(d.m || '')).slice(0, 48).join('');
      hasPhoto = !!(typeof d.p === 'string' && d.p);
      meta.to = to;
      meta.f = from;
      meta.s = snippet;
    } catch { /* ignore */ }
  }

  // 8 位随机 ID：配置 Durable Object 时由单例串行发号并记录已发放 ID，跨 isolate 也不撞号
  const id = await allocateLetterId(env);
  if (!id) return fail('internal', 500);
  const value = await gzip(cleanPayload);
  const keep = expiresAt ? { expiration: expiresAt + KEEP_AFTER_EXPIRY } : {};
  const brief = { c: now, e: expiresAt, x: enc, t: theme, to: meta.to, f: meta.f, s: meta.s, m: maxViews };

  // 后台元数据：IP / UA 只存哈希，加密信不存任何正文相关字段
  const ua = (req.headers.get('user-agent') || '').slice(0, MAX_UA);
  const adminRec = {
    id,
    createdAt: now,
    expiresAt,
    revoked: false,
    locked: !!enc,
    theme,
    // 上传了自己的照片：后台主题显示“自定义”，底层主题仍保留用于纸色/树色
    customTheme: hasPhoto,
    to: enc ? '' : to,
    from: enc ? '' : from,
    snippet: enc ? '' : snippet,
    viewCount: 0,
    maxViews,
    risk: 'none',
    adminNote: '',
    flaggedAt: null,
    updatedAt: now,
    lastAccessAt: null,
    ipHash: await purposeHash(env, 'admin-ip', ipRaw),
    userAgentHash: await purposeHash(env, 'admin-ua', ua),
    createdAtIso: new Date(now * 1000).toISOString(),
    reviewedAt: null,
  };

  await Promise.all([
    env.LETTERS.put('letter:' + id, value, { metadata: meta, ...keep }),
    env.LETTERS.put('meta:' + id, JSON.stringify(brief), keep),
    saveAdminMeta(env, id, adminRec, keep),
  ]);

  const origin = new URL(req.url).origin;
  created = true;
  return json({
    id,
    url: origin + '/s/' + id,
    manage: origin + '/m/' + id + '#k=' + ownerKey,
    key: ownerKey,
    expiresAt,
    maxViews,
  });
  } finally {
    if (pendingSlot) {
      const left = (pendingCreates.get(ip) || 1) - 1;
      if (left > 0) pendingCreates.set(ip, left); else pendingCreates.delete(ip);
      // 成功创建后再把计数镜像进 KV：进行中的占位只放在 isolate 内，避免 KV 与占位重复计数
      if (created) {
        try {
          const cur = Number(await env.LETTERS.get(bucket)) || 0;
          await env.LETTERS.put(bucket, String(Math.max(cur, fallbackCount)), { expirationTtl: 3600 * 2 });
        } catch { /* ignore */ }
      }
    }
    if (counterReserved && !created) {
      try {
        const r = await counterCall(env, 'create:' + ip, '/create/release', { hour });
        try { await env.LETTERS.put(bucket, String(Math.max(0, Number(r.used) || 0)), { expirationTtl: 3600 * 2 }); } catch { /* ignore */ }
      } catch { /* ignore */ }
    }
  }
}

/* ---------- 信的漫游空间：公开信 ----------
   与首页私密信件完全分开：这里的信提交即公开，种在漫游空间的路上，
   每个进入漫游空间的人都能点开读。独立写信页必须醒目告知这一点，
   服务端也要求 publicAck=true 才收，避免绕过告知直接投稿。
   存储：KV 前缀 roam:，key 用反转时间戳让 list() 天然最新在前；
   值只存 to/from/body/theme/createdAt，不存 IP/UA/设备信息。
   防滥用：Turnstile（配置时）+ 同 IP 每小时限量 + 敏感词/外链/联系方式基础过滤；
   管理员可在后台接口删除（moderator 及以上），删除记审计。 */
const ROAM_RATE_LIMIT = 5;       // 同一 IP 每小时最多在漫游空间种 5 棵
const ROAM_GLOBAL_DAILY_LIMIT = 100; // 全站每天最多新种 100 棵，防换 IP 刷满列表
const ROAM_REPORT_LIMIT = 10;    // 同一 IP 每小时最多举报 10 次
const ROAM_TTL = 180 * 86400;    // 公开信保留 180 天，到期自动清理
const ROAM_LIST_LIMIT = 60;      // 漫游页一次最多带回最新 60 封公开信
const ROAM_CURSOR_LIMIT = 20;    // 翻看更早的信时每页最多返回 20 封
const ROAM_MINE_LIMIT = 50;      // 「我种过的树」按本机凭证一次最多回查 50 棵
const ROAM_SCAN_PAGES = 3;       // 索引缺失时最多回退扫描的页数（每页 200 键）
const ROAM_SCAN_PAGE_SIZE = 200;
const ROAM_HOT_WINDOW = 120;       // 热门排序只统计最近这么多封公开信
const ROAM_HOT_LIMIT = 60;         // 热门一次最多返回这么多封
const ROAM_HOT_SCAN_MAX = 240;     // 主题筛选时热门最多扫描的公开信数量
const ROAM_VIEW_MAX = 999999;      // 单封公开信打开次数上限（防异常值）
const ROAM_VIEWS_PREFIX = 'roamviews:'; // 公开信打开次数，卡片展示与热门排序用
const ADMIN_ROAM_LIMIT = 20;       // 后台漫游公开信列表默认每页条数
const ADMIN_ROAM_MAX_LIMIT = 50;   // 后台漫游公开信列表每页上限
const ADMIN_ROAM_SCAN_MAX = 200;   // 后台带筛选时单次最多扫描的公开信数量
const ROAM_PREFIX = 'roam:';
const ROAM_ID_PREFIX = 'roamid:'; // ID 到 KV key 的索引，供本机凭证回查自己种的树
const pendingRoamCreates = new Map();
let pendingRoamGlobal = 0;
// 基础敏感词：挡明显违规/引流；归一化后匹配，拆字/加符号/谐音写法也挡得住一部分，
// 仍以管理员事后删除与举报为兜底，宁可漏过也不误伤正常信件
const ROAM_BLOCKED = [
  // 赌博博彩
  '赌博', '博彩', '彩票代购', '赌球', '赌场', '六合彩', '时时彩', '网赌', 'dubo', 'bocai',
  // 色情招嫖
  '色情', '裸聊', '约炮', '嫖娼', '卖淫', '援交', '成人视频', '黄片', 'se情', 'luoliao',
  // 诈骗引流
  '刷单', '兼职赚钱', '日赚', '月入过万', '稳赚不赔', '投资理财群', '杀猪盘', '冒充客服',
  '加微信', '微信号', '威信号', '薇信号', 'v信', 'vx号', '加qq', 'qq号', '私聊我', '扫码进群',
  '加我好友', '私信我领', '免费领取', '点击领取', '点链接', '复制口令',
  // 违法服务
  '代开发票', '办证', '贷款秒批', '信用卡套现', '套现', '代写论文', '代考', '替考',
  '出售身份证', '买卖银行卡', '跑分', '洗钱', '毒品', '冰毒', '大麻出售', '枪支',
  // 辱骂骚扰（只挡最明显的）
  '去死吧', '杀了你', '人肉搜索', '开盒挂人',
];
function roamNormalize(text) {
  // NFKC 折全角/兼容字 → 小写 → 去掉一切分隔符与标点，拆字加符号也拼得回来
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
}
function roamContentBlocked(text) {
  const s = String(text || '');
  const norm = roamNormalize(s);
  for (const w of ROAM_BLOCKED) if (norm.includes(roamNormalize(w))) return true;
  // 外链与联系方式：公开信不许引流，也不许把手机号/身份证号挂到路上；
  // 域名里夹空格/中文句号的写法一并挡
  if (/https?\s*[:：]\s*\/\s*\//i.test(s)) return true;
  if (/www\s*[.。．]/i.test(s)) return true;
  if (/[a-z0-9-]+\s*[.。．]\s*(com|cn|net|org|io|xyz|top|vip|cc|me)\b/i.test(s)) return true;
  const digits = s.replace(/\D/g, '');
  if (/1[3-9]\d{9}/.test(digits)) return true;
  if (/\d{17}[\dx]/i.test(s.replace(/[\s-]/g, ''))) return true;
  return false;
}
function roamKey(nowMs, id) {
  return ROAM_PREFIX + String(9999999999999 - nowMs).padStart(13, '0') + ':' + id;
}
function roamRemainingTtl(d, nowSec) {
  const created = Number(d && d.createdAt) || nowSec;
  return Math.max(60, Math.min(ROAM_TTL, ROAM_TTL - Math.max(0, nowSec - created)));
}
function roamPublicFields(d, key) {
  return {
    id: String(d.id || key.split(':').pop() || ''),
    to: normalizeName(d.to || '路过的人').slice(0, MAX_NAME) || '路过的人',
    from: normalizeName(d.from || '种树的人').slice(0, MAX_NAME) || '种树的人',
    body: normalizeBody(d.body).slice(0, MAX_BODY),
    theme: THEMES.has(d.theme) ? d.theme : 'leaves',
    createdAt: Number(d.createdAt) || 0,
  };
}
/* 公开列表分页：按 KV 键顺序（反转时间戳，最新在前）向后翻。
   startCursor 为空时从最新开始；返回 { letters, nextCursor, scanned, scanCapped }，
   nextCursor 为 null 表示已到尽头。游标原样来自 KV list，不自行拼接偏移。
   opts.reports=true 时为每条附带后台用的举报计数（公开接口不要打开）。
   opts.filter 存在时在服务端逐条过滤：每页只取“还差几封”的键数，保证游标推进后
   不会跳过同一页里尚未返回的匹配项；单次最多扫描 opts.maxScan 封，到上限时
   scanCapped=true 并保留 nextCursor，供“下一页”继续扫描。 */
async function listRoamLettersPage(env, limit, startCursor, { reports = false, filter = null, maxScan = 0 } = {}) {
  const out = [];
  let cursorIn = startCursor;
  let nextCursor = null;
  let scanned = 0;
  let scanCapped = false;
  let exhausted = false;
  // 有筛选且 limit 很小（如 1）时要多翻几页才能扫到扫描上限，页数上限跟着 maxScan 走
  const pageCap = filter ? Math.max(12, Math.min(400, (maxScan || 200) + 2)) : 12;
  for (let page = 0; page < pageCap && out.length < limit; page++) {
    const want = Math.max(1, limit - out.length);
    const r = await env.LETTERS.list({ prefix: ROAM_PREFIX, limit: want, cursor: cursorIn });
    const keys = (r && r.keys) || [];
    scanned += keys.length;
    const rows = await mapLimit(keys, 8, async k => {
      try {
        const raw = await env.LETTERS.get(k.name);
        if (!raw) return null;
        const d = JSON.parse(raw);
        if (!d || typeof d.body !== 'string' || !d.body.trim()) return null;
        const rec = roamPublicFields(d, k.name);
        if (filter && !filter(rec)) return null;
        if (reports) {
          let count = 0;
          try {
            const rep = JSON.parse(await env.LETTERS.get('roamrep:' + rec.id) || 'null');
            count = Math.max(0, Number(rep && rep.count) || 0);
          } catch { count = 0; }
          rec.reports = count;
        }
        return rec;
      } catch { return null; /* 坏记录跳过，不拖垮列表 */ }
    });
    for (const rec of rows) {
      if (rec && out.length < limit) out.push(rec);
    }
    if (!r || r.list_complete || !r.cursor) { exhausted = true; break; }
    nextCursor = r.cursor;
    if (out.length >= limit) break;
    if (maxScan && scanned >= maxScan) { scanCapped = true; break; }
    cursorIn = r.cursor;
  }
  if (exhausted) nextCursor = null;
  return { letters: out, nextCursor, scanned, scanCapped };
}

/* 按 id 找一条公开信：先查 roamid:<id> 索引（O(1)），索引缺失（v73 前历史记录或写入失败）
   时在最近 ROAM_SCAN_PAGES 页里回退扫描，命中后按剩余寿命惰性补建索引。
   返回 { letter, pending, staleIndex }：
   - letter：带 _key 的原始记录（含 deleteHash，只供内部使用，不能直接返回给前端）
   - pending=true：索引缺失、扫描窗口没扫完或 KV 读失败，无法确认这棵树是否还在
   - staleIndex=true：索引指向的记录已不存在（过期/被删），调用方可顺手清理索引
   只有 letter=null 且 pending=false 才表示确认不存在，调用方才能返回 404。 */
async function findRoamLetter(env, id, nowSec = Math.floor(Date.now() / 1000)) {
  const parse = raw => {
    if (!raw) return null;
    try {
      const d = JSON.parse(raw);
      if (d && typeof d.body === 'string' && d.body.trim()) return d;
    } catch { /* 坏记录按不存在处理 */ }
    return null;
  };
  try {
    const ref = await env.LETTERS.get(ROAM_ID_PREFIX + id);
    if (ref && ref.startsWith(ROAM_PREFIX) && ref.endsWith(':' + id)) {
      const d = parse(await env.LETTERS.get(ref));
      if (d) return { letter: { ...d, _key: ref }, pending: false, staleIndex: false };
      return { letter: null, pending: false, staleIndex: true };
    }
  } catch { /* 索引读失败时继续尝试扫描；扫描也失败则按 pending 处理 */ }
  let cursor;
  for (let page = 0; page < ROAM_SCAN_PAGES; page++) {
    let r;
    try { r = await env.LETTERS.list({ prefix: ROAM_PREFIX, limit: ROAM_SCAN_PAGE_SIZE, cursor }); }
    catch { return { letter: null, pending: true, staleIndex: false }; }
    const keys = (r && r.keys) || [];
    for (const k of keys) {
      const keyName = String(k && k.name || '');
      if (!keyName.endsWith(':' + id)) continue;
      let raw;
      try { raw = await env.LETTERS.get(keyName); }
      catch { return { letter: null, pending: true, staleIndex: false }; }
      const d = parse(raw);
      if (!d) continue;
      try {
        await env.LETTERS.put(ROAM_ID_PREFIX + id, keyName, { expirationTtl: roamRemainingTtl(d, nowSec) });
      } catch { /* 索引补建失败下次还会再扫到 */ }
      return { letter: { ...d, _key: keyName }, pending: false, staleIndex: false };
    }
    if (!r || r.list_complete || !r.cursor) return { letter: null, pending: false, staleIndex: false };
    cursor = r.cursor;
  }
  return { letter: null, pending: true, staleIndex: false };
}

/* 删除前顺手清掉指向已失效记录的 roamid 索引 */
async function clearStaleRoamIndex(env, id) {
  try { await env.LETTERS.delete(ROAM_ID_PREFIX + id); } catch { /* ignore */ }
}

/* 以有限并发逐项执行异步任务；单条失败不影响其它项 */
async function forEachLimited(items, concurrency, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try { await fn(items[i], i); } catch { /* 单条失败不影响其它项 */ }
    }
  });
  await Promise.all(workers);
}

/* 定时增量修复：每小时扫最近一页漫游信（200 键），给缺失/写坏的 roamid 索引补建；
   再扫一页 roamid 索引，确认主记录已不存在（过期/被删）或索引值非法时清理悬空索引；
   幂等，读取按 16 并发分批，单条失败留给下一次 cron。 */
async function repairRecentRoamIndexes(env) {
  let r;
  try { r = await env.LETTERS.list({ prefix: ROAM_PREFIX, limit: ROAM_SCAN_PAGE_SIZE }); }
  catch { return 0; }
  const keys = (r && r.keys) || [];
  const entries = [];
  const seen = new Set();
  for (const k of keys) {
    const keyName = String(k && k.name || '');
    const id = keyName.slice(keyName.lastIndexOf(':') + 1);
    if (!/^[a-z0-9]{6,16}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    entries.push({ keyName, id });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  let checked = entries.length;
  let repaired = 0;
  let cleaned = 0;
  await forEachLimited(entries, 16, async ({ keyName, id }) => {
    let ref;
    try { ref = await env.LETTERS.get(ROAM_ID_PREFIX + id); } catch { return; }
    if (ref === keyName) return;
    let raw;
    try { raw = await env.LETTERS.get(keyName); } catch { return; }
    let d = null;
    try { d = JSON.parse(raw); } catch { return; }
    if (!d || typeof d.body !== 'string' || !d.body.trim()) return;
    try {
      await env.LETTERS.put(ROAM_ID_PREFIX + id, keyName, { expirationTtl: roamRemainingTtl(d, nowSec) });
      repaired++;
    } catch { /* 单条失败不影响其它键 */ }
  });

  let ir;
  try { ir = await env.LETTERS.list({ prefix: ROAM_ID_PREFIX, limit: ROAM_SCAN_PAGE_SIZE }); }
  catch { ir = null; }
  const idxKeys = (ir && ir.keys) || [];
  await forEachLimited(idxKeys, 16, async k => {
    const idxName = String(k && k.name || '');
    const id = idxName.slice(ROAM_ID_PREFIX.length);
    if (!/^[a-z0-9]{6,16}$/.test(id)) return;
    let target = null;
    try { target = await env.LETTERS.get(idxName); } catch { return; }
    if (target && target.startsWith(ROAM_PREFIX) && target.endsWith(':' + id)) {
      let raw;
      try { raw = await env.LETTERS.get(target); } catch { return; }
      let d = null;
      try { d = JSON.parse(raw); } catch { d = null; }
      if (d && typeof d.body === 'string' && d.body.trim()) return;
    }
    // 主记录读成功且为空/损坏，或索引值本身非法：确认悬空后删除；
    // 上面的读取异常已提前 return，不会因 KV 抖动误删索引。
    try { await env.LETTERS.delete(idxName); cleaned++; } catch { /* ignore */ }
  });

  if (repaired || cleaned) {
    try {
      console.log(JSON.stringify({ evt: 'roam_index_repair', checked, repaired, cleaned }));
    } catch { /* ignore */ }
  }
  return repaired + cleaned;
}

/* 公开信打开次数：按 id 批量读取（热门排序与卡片展示用），失败按 0 处理 */
async function roamViewsOf(env, ids) {
  const out = new Map();
  await mapLimit(ids, 8, async id => {
    try {
      const n = Math.floor(Number(await env.LETTERS.get(ROAM_VIEWS_PREFIX + id)) || 0);
      if (n > 0) out.set(id, Math.min(ROAM_VIEW_MAX, n));
    } catch { /* 读取失败按 0 处理，不影响列表 */ }
  });
  return out;
}
async function withRoamViews(env, letters) {
  if (!letters.length) return letters;
  const views = await roamViewsOf(env, letters.map(l => l.id));
  return letters.map(l => ({ ...l, views: views.get(l.id) || 0 }));
}
const roamViewSeen = new Map(); // 同 IP 同信件每小时只计一次打开，隔离在单个 isolate 内即可
/* 记录一次公开信打开（前端打开信件时上报）：先确认树还在，再给计数 +1，TTL 跟记录剩余寿命对齐 */
async function countRoamView(env, id, req) {
  const nowMs = Date.now();
  let ip = 'local';
  try { ip = req.headers.get('cf-connecting-ip') || 'local'; } catch { /* ignore */ }
  const seenKey = ip + '|' + id;
  const prev = Number(roamViewSeen.get(seenKey)) || 0;
  if (prev && nowMs - prev < 3600 * 1000) {
    return json({ ok: true, counted: false }, 200, { 'cache-control': 'no-store' });
  }
  if (roamViewSeen.size > 5000) roamViewSeen.clear();
  roamViewSeen.set(seenKey, nowMs);
  const found = await findRoamLetter(env, id);
  if (!found.letter || typeof found.letter.body !== 'string' || !found.letter.body.trim()) {
    roamViewSeen.delete(seenKey); // 没这棵树或读失败：不占用本小时的计数机会
    return json({ error: 'not_found' }, found.pending ? 503 : 404, { 'cache-control': 'no-store' });
  }
  const key = ROAM_VIEWS_PREFIX + id;
  let current = 0;
  try { current = Number(await env.LETTERS.get(key)) || 0; } catch { current = 0; }
  const next = Math.min(ROAM_VIEW_MAX, Math.max(0, Math.floor(current)) + 1);
  try {
    await env.LETTERS.put(key, String(next), {
      expirationTtl: roamRemainingTtl(found.letter, Math.floor(nowMs / 1000)),
    });
  } catch { /* 写入失败不影响读信 */ }
  return json({ ok: true, counted: true, views: next }, 200, { 'cache-control': 'no-store' });
}
async function roamLettersList(env, url) {
  const idsRaw = url && url.searchParams.get('ids');
  if (idsRaw !== null) {
    // 供「我种过的树」按本机保存的 ID 回查；只返回公开字段，不返回删除哈希。
    // 优先走 roamid:<id> 索引；索引缺失（v73 前历史记录或写入失败）时回退扫描
    // 最近的 roam: 记录并把索引惰性补上。只有确认扫完整个窗口后仍未命中的 ID
    // 才放进 missing，窗口外的放进 pending，前端据此只清理已确认失效的凭证。
    const ids = [...new Set(idsRaw.split(',')
      .map(s => s.trim())
      .filter(s => /^[a-z0-9]{6,16}$/.test(s)))].slice(0, ROAM_MINE_LIMIT);
    const nowSec = Math.floor(Date.now() / 1000);
    const found = new Map();
    const unresolved = new Set();
    // 多个 id 并行查索引（最多 8 并发），「我种过的树」有 50 棵时不再串行等 100 次 KV
    const lookedUp = await mapLimit(ids, 8, async id => {
      try {
        const ref = await env.LETTERS.get(ROAM_ID_PREFIX + id);
        if (ref && ref.startsWith(ROAM_PREFIX) && ref.endsWith(':' + id)) {
          const raw = await env.LETTERS.get(ref);
          if (raw) {
            const d = JSON.parse(raw);
            if (d && typeof d.body === 'string' && d.body.trim()) {
              const pub = roamPublicFields(d, ref);
              if (pub.id === id) return pub;
            }
          }
        }
      } catch { /* 单条坏记录或 KV 抖动：留给下面扫描兜底 */ }
      return null;
    });
    ids.forEach((id, i) => {
      if (lookedUp[i]) found.set(id, lookedUp[i]);
      else unresolved.add(id);
    });
    let complete = true;
    if (unresolved.size) {
      let cursor;
      for (let page = 0; page < ROAM_SCAN_PAGES && unresolved.size; page++) {
        let r = null;
        try { r = await env.LETTERS.list({ prefix: ROAM_PREFIX, limit: ROAM_SCAN_PAGE_SIZE, cursor }); }
        catch { complete = false; break; }
        const keys = (r && r.keys) || [];
        // 先挑出本页里还没解决的 id，再按 8 并发读取，避免串行扫整页
        const cand = [];
        for (const k of keys) {
          const keyName = String(k && k.name || '');
          const tail = keyName.split(':').pop() || '';
          if (unresolved.has(tail)) cand.push(keyName);
        }
        const rows = await mapLimit(cand, 8, async keyName => {
          try {
            const raw = await env.LETTERS.get(keyName);
            if (!raw) return null;
            const d = JSON.parse(raw);
            if (!d || typeof d.body !== 'string' || !d.body.trim()) return null;
            return { keyName, d, pub: roamPublicFields(d, keyName) };
          } catch { return null; /* 单条坏记录跳过 */ }
        });
        for (const row of rows) {
          if (!row || !unresolved.has(row.pub.id)) continue;
          found.set(row.pub.id, row.pub);
          unresolved.delete(row.pub.id);
          // 惰性补建索引，TTL 与记录剩余寿命对齐
          try {
            await env.LETTERS.put(ROAM_ID_PREFIX + row.pub.id, row.keyName, {
              expirationTtl: roamRemainingTtl(row.d, nowSec),
            });
          } catch { /* 索引补建失败下次回查会再扫到 */ }
        }
        if (!r || r.list_complete || !r.cursor) break;
        cursor = r.cursor;
        if (page === ROAM_SCAN_PAGES - 1) complete = false; // 还有下一页但到达扫描上限
      }
    }
    const letters = ids.map(id => found.get(id)).filter(Boolean);
    const missing = [];
    const pending = [];
    for (const id of ids) {
      if (found.has(id)) continue;
      if (unresolved.has(id) && complete) missing.push(id);
      else if (unresolved.has(id)) pending.push(id);
    }
    // 信息流「只看我种的」也要展示打开次数：带 withViews=1 时同样附带 views
    const withViewCounts = (url && url.searchParams.get('withViews')) === '1';
    const outLetters = withViewCounts ? await withRoamViews(env, letters) : letters;
    return json({ letters: outLetters, missing, pending }, 200, { 'cache-control': 'no-store' });
  }
  // 主题筛选（白名单）与热门排序：两者都可与游标翻页组合，热门只出最近窗口的一屏
  const themeRaw = String((url && url.searchParams.get('theme')) || '');
  const theme = THEMES.has(themeRaw) ? themeRaw : '';
  const filter = theme ? (rec => rec.theme === theme) : null;
  const sortHot = (url && url.searchParams.get('sort')) === 'hot';
  const withViews = sortHot || (url && url.searchParams.get('withViews')) === '1';
  if (sortHot) {
    const scanned = await listRoamLettersPage(env, ROAM_HOT_WINDOW, undefined, {
      filter, maxScan: ROAM_HOT_SCAN_MAX,
    });
    const views = await roamViewsOf(env, scanned.letters.map(l => l.id));
    const letters = scanned.letters
      .map(l => ({ ...l, views: views.get(l.id) || 0 }))
      .sort((a, b) => (b.views - a.views) || (b.createdAt - a.createdAt))
      .slice(0, ROAM_HOT_LIMIT);
    return json({ letters, nextCursor: null, hot: true }, 200, { 'cache-control': 'no-store' });
  }
  const cursorRaw = url && url.searchParams.get('cursor');
  if (cursorRaw) {
    // 翻看更早的信：游标来自上一页响应的 nextCursor，非法游标返回 400 而不是悄悄回到第一页
    if (!/^[A-Za-z0-9+/_=-]{1,512}$/.test(cursorRaw)) {
      return json({ error: 'bad_cursor' }, 400, { 'cache-control': 'no-store' });
    }
    const limitRaw = Number(url.searchParams.get('limit'));
    const limit = Math.min(ROAM_CURSOR_LIMIT,
      Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : ROAM_CURSOR_LIMIT));
    let page;
    try {
      page = await listRoamLettersPage(env, limit, cursorRaw, {
        filter, maxScan: filter ? ROAM_HOT_SCAN_MAX : 0,
      });
    } catch { return json({ error: 'bad_cursor' }, 400, { 'cache-control': 'no-store' }); }
    const letters = withViews ? await withRoamViews(env, page.letters) : page.letters;
    return json({ letters, nextCursor: page.nextCursor }, 200, { 'cache-control': 'no-store' });
  }
  const page = await listRoamLettersPage(env, ROAM_LIST_LIMIT, undefined, {
    filter, maxScan: filter ? ROAM_HOT_SCAN_MAX : 0,
  });
  const letters = withViews ? await withRoamViews(env, page.letters) : page.letters;
  return json({ letters, nextCursor: page.nextCursor }, 200, { 'cache-control': 'public, max-age=30' });
}
async function createRoamLetter(req, env, ctx) {
  const fail = (code, status = 400, extra = {}) => {
    bumpErrorMetric(env, ctx, 'roam.' + code);
    return json({ error: code }, status, extra);
  };
  const parsed = await readBody(req, 16384);
  if (parsed.tooLarge) return fail('too_large', 413);
  const body = parsed.body;
  if (!body || typeof body !== 'object') return fail('bad_request');
  // 必须确认已知晓公开：前端独立写信页勾选后才带这个字段
  if (body.publicAck !== true) return fail('public_ack_required');
  if (typeof body.body !== 'string' || !normalizeBody(body.body).trim()) return fail('bad_request');
  if ([...normalizeBody(body.body).trim()].length > MAX_BODY) return fail('too_long');
  if (body.to !== undefined && !validName(body.to)) return fail('bad_name');
  if (body.from !== undefined && !validName(body.from)) return fail('bad_name');
  const theme = body.theme === undefined ? 'leaves' : body.theme;
  if (typeof theme !== 'string' || !THEMES.has(theme)) return fail('bad_theme');
  const to = normalizeName(body.to || '') || '路过的人';
  const from = normalizeName(body.from || '') || '种树的人';
  const text = normalizeBody(body.body).trim();
  if (roamContentBlocked(to + '\n' + from + '\n' + text)) return fail('sensitive_content', 422);

  const ipRaw = req.headers.get('cf-connecting-ip') || 'local';
  const ip = await purposeHash(env, 'roam-ip', ipRaw);
  // 先过人机验证再占用额度，验证失败不消耗限频名额
  if (turnstileSettings(env)) {
    const tsToken = typeof body.turnstileToken === 'string' && body.turnstileToken
      ? body.turnstileToken
      : (req.headers.get('cf-turnstile-response') || '');
    const turnstile = await verifyTurnstile(env, tsToken, ipRaw);
    if (!turnstile.ok) {
      if (turnstile.error === 'turnstile_unavailable') return fail('turnstile_unavailable', 503, { 'retry-after': '5' });
      return fail(turnstile.error, 403);
    }
  }
  const bucket = 'rl:roam:' + ip + ':' + new Date().toISOString().slice(0, 13);
  const limit = Number(env.ROAM_RATE_LIMIT) || ROAM_RATE_LIMIT;
  const hour = Math.floor(Date.now() / 3600000);
  const retry = () => String(Math.max(1, (hour + 1) * 3600 - Math.floor(Date.now() / 1000)));
  // 全站日上限：换 IP 也刷不满列表，站长寄语另有固定占位（前端合并逻辑）
  const nowDate = new Date();
  const dayKey = nowDate.toISOString().slice(0, 10);
  const dayBucket = 'rl:roam:global:' + dayKey;
  const dayResetAt = Math.floor(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() + 1) / 1000);
  const globalLimit = Number(env.ROAM_GLOBAL_DAILY_LIMIT) || ROAM_GLOBAL_DAILY_LIMIT;
  const retryTomorrow = () => String(Math.max(1, dayResetAt - Math.floor(Date.now() / 1000)));
  const hasCounters = countersAvailable(env);
  // 全站日配额对象名已经按 UTC 日期隔离（roam-global:<dayKey>）；hour 固定传 0，
  // 另用 resetAt 告诉 DO 真正的重置时间（次日 UTC 0 点），避免按小时公式把闹钟算到 1970 年
  let reservedDo = false;
  let fallbackSlot = false;
  let fallbackIpNext = 0;
  let fallbackGlobalNext = 0;
  let doIpUsed = 0;
  let doGlobalUsed = 0;
  if (hasCounters) {
    // 种树限频（每 IP 每小时）与全站日上限都交给 Durable Object 原子占位，跨 isolate 并发也不会超额
    let r;
    try {
      r = await counterCall(env, 'roam-create:' + ip, '/create/reserve', { hour, limit });
    } catch { return fail('internal', 503); }
    if (!r.ok) {
      return fail('rate_limited', 429, {
        'retry-after': String(r.retryAfter || Math.max(1, (hour + 1) * 3600 - Math.floor(Date.now() / 1000))),
      });
    }
    doIpUsed = Math.max(1, Number(r.used) || 1);
    let rg;
    try {
      rg = await counterCall(env, 'roam-global:' + dayKey, '/create/reserve', { hour: 0, limit: globalLimit, resetAt: dayResetAt });
    } catch {
      try { await counterCall(env, 'roam-create:' + ip, '/create/release', { hour }); } catch { /* ignore */ }
      return fail('internal', 503);
    }
    if (!rg.ok) {
      try { await counterCall(env, 'roam-create:' + ip, '/create/release', { hour }); } catch { /* ignore */ }
      return fail('global_rate_limited', 429, { 'retry-after': retryTomorrow() });
    }
    doGlobalUsed = Math.max(1, Number(rg.used) || 1);
    reservedDo = true;
  } else {
    // 未绑定 DO 的本地/旧部署：KV 读改写 + isolate 内占位（近似）
    const used = Number(await env.LETTERS.get(bucket)) || 0;
    const pending = pendingRoamCreates.get(ip) || 0;
    if (used + pending >= limit) return fail('rate_limited', 429, { 'retry-after': retry() });
    const globalUsed = Number(await env.LETTERS.get(dayBucket)) || 0;
    if (globalUsed + pendingRoamGlobal >= globalLimit) {
      return fail('global_rate_limited', 429, { 'retry-after': retryTomorrow() });
    }
    pendingRoamCreates.set(ip, pending + 1);
    pendingRoamGlobal++;
    fallbackSlot = true;
    fallbackIpNext = used + pending + 1;
    fallbackGlobalNext = globalUsed + pendingRoamGlobal;
  }
  let created = false;
  try {
    const nowMs = Date.now();
    const id = randomId(10);
    // 一次性自助删除凭证：原文只在本次响应里返回一次，KV 只存哈希；
    // 前端存 localStorage，种错了可自己删，不用等管理员
    const deleteToken = randomId(24);
    const rec = {
      id, to, from, body: text, theme,
      createdAt: Math.floor(nowMs / 1000),
      deleteHash: await sha256hex(deleteToken),
    };
    const recKey = roamKey(nowMs, id);
    await env.LETTERS.put(recKey, JSON.stringify(rec), { expirationTtl: ROAM_TTL });
    try { await env.LETTERS.put(ROAM_ID_PREFIX + id, recKey, { expirationTtl: ROAM_TTL }); } catch { /* ignore */ }
    created = true;
    const { deleteHash, ...pub } = rec;
    return json({ ok: true, letter: pub, deleteToken, url: '/roam?planted=' + id, shareUrl: '/roam/l/' + id });
  } finally {
    if (fallbackSlot) {
      const left = (pendingRoamCreates.get(ip) || 1) - 1;
      if (left > 0) pendingRoamCreates.set(ip, left); else pendingRoamCreates.delete(ip);
      pendingRoamGlobal = Math.max(0, pendingRoamGlobal - 1);
    }
    if (created) {
      // KV 只保留一份计数镜像，供后台与无 DO 环境兜底查看
      const ipVal = fallbackSlot ? fallbackIpNext : doIpUsed;
      const globalVal = fallbackSlot ? fallbackGlobalNext : doGlobalUsed;
      try { await env.LETTERS.put(bucket, String(ipVal), { expirationTtl: 3600 * 2 }); } catch { /* ignore */ }
      try { await env.LETTERS.put(dayBucket, String(globalVal), { expirationTtl: 3600 * 36 }); } catch { /* ignore */ }
    } else if (reservedDo) {
      try { await counterCall(env, 'roam-create:' + ip, '/create/release', { hour }); } catch { /* ignore */ }
      try { await counterCall(env, 'roam-global:' + dayKey, '/create/release', { hour: 0 }); } catch { /* ignore */ }
    }
  }
}
/* 后台漫游公开信列表：游标分页（默认每页 20，最多 50），支持关键词/收件人/署名/主题
   服务端筛选（按最新顺序扫描，单次最多扫 200 封，扫不完用 nextCursor 继续）；
   每条附带举报数，不返回内部字段。 */
async function adminRoamLetters(env, url) {
  const cursorRaw = (url && url.searchParams.get('cursor')) || '';
  if (cursorRaw && !/^[A-Za-z0-9+/_=-]{1,512}$/.test(cursorRaw)) {
    return adminJson({ error: 'bad_cursor' }, 400);
  }
  const limitRaw = Number(url && url.searchParams.get('limit'));
  const limit = Math.min(ADMIN_ROAM_MAX_LIMIT,
    Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : ADMIN_ROAM_LIMIT));
  const q = String((url && url.searchParams.get('q')) || '').trim().toLowerCase().slice(0, 100);
  const to = String((url && url.searchParams.get('to')) || '').trim().slice(0, MAX_NAME);
  const from = String((url && url.searchParams.get('from')) || '').trim().slice(0, MAX_NAME);
  const theme = String((url && url.searchParams.get('theme')) || '').trim().slice(0, 24);
  const hasFilter = !!(q || to || from || theme);
  const filter = hasFilter ? rec => {
    if (to && rec.to.indexOf(to) < 0) return false;
    if (from && rec.from.indexOf(from) < 0) return false;
    if (theme && rec.theme !== theme) return false;
    if (q && (rec.id + ' ' + rec.to + ' ' + rec.from + ' ' + rec.body).toLowerCase().indexOf(q) < 0) return false;
    return true;
  } : null;
  let page;
  try {
    page = await listRoamLettersPage(env, limit, cursorRaw || undefined,
      { reports: true, filter, maxScan: hasFilter ? ADMIN_ROAM_SCAN_MAX : 0 });
  } catch {
    return adminJson({ error: 'bad_cursor' }, 400);
  }
  return adminJson({
    letters: page.letters,
    nextCursor: page.nextCursor,
    scanned: page.scanned,
    scanCapped: page.scanCapped,
  });
}
/* 删除公开信后顺手清掉对应举报计数对象（计数与同 IP 去重状态）；失败不阻断删除，只记诊断指标 */
async function purgeRoamReportCounter(env, ctx, id) {
  if (!countersAvailable(env)) return;
  try {
    await counterCall(env, 'roam-rep:' + id, '/purge', {});
  } catch {
    bumpErrorMetric(env, ctx, 'roam.report_purge_failed');
  }
}
async function adminDeleteRoamLetter(id, env, actor, ctx) {
  const found = await findRoamLetter(env, id);
  if (found.pending) return adminJson({ error: 'pending' }, 503, { 'retry-after': '5' });
  const hit = found.letter;
  if (!hit) {
    if (found.staleIndex) await clearStaleRoamIndex(env, id);
    return adminJson({ error: 'missing' }, 404);
  }
  await env.LETTERS.delete(hit._key);
  try { await env.LETTERS.delete('roamrep:' + id); } catch { /* ignore */ }
  try { await env.LETTERS.delete(ROAM_ID_PREFIX + id); } catch { /* ignore */ }
  await purgeRoamReportCounter(env, ctx, id);
  await audit(env, { action: 'roam_delete', result: 'ok', actor, letterId: id, detail: '漫游空间公开信已删除' });
  return adminJson({ ok: true, id });
}

/* 自助删除：凭种树时返回的一次性凭证删自己的公开信 */
async function deleteOwnRoamLetter(id, req, env, ctx) {
  const parsed = await readBody(req, 4096);
  const token = parsed.body && typeof parsed.body.deleteToken === 'string' ? parsed.body.deleteToken : '';
  if (!token) return json({ error: 'bad_request' }, 400);
  const found = await findRoamLetter(env, id);
  if (found.pending) {
    // 索引缺失且扫描窗口没扫完（或 KV 读失败）：不能当成 404，否则前端会误清本机凭证
    bumpErrorMetric(env, ctx, 'roam.delete_pending');
    return json({ error: 'pending' }, 503, { 'retry-after': '5' });
  }
  const hit = found.letter;
  if (!hit) {
    if (found.staleIndex) await clearStaleRoamIndex(env, id);
    return json({ error: 'missing' }, 404);
  }
  if (!hit.deleteHash || !timingSafeEqual(await sha256hex(token), hit.deleteHash)) {
    bumpErrorMetric(env, ctx, 'roam.delete_forbidden');
    return json({ error: 'forbidden' }, 403);
  }
  await env.LETTERS.delete(hit._key);
  try { await env.LETTERS.delete('roamrep:' + id); } catch { /* ignore */ }
  try { await env.LETTERS.delete(ROAM_ID_PREFIX + id); } catch { /* ignore */ }
  await purgeRoamReportCounter(env, ctx, id);
  return json({ ok: true, id });
}

/* 举报：限频 + 同 IP 同信 24 小时只计一次；计数只进后台列表，不公开 */
async function reportRoamLetter(id, req, env, ctx) {
  const found = await findRoamLetter(env, id);
  if (found.pending) {
    bumpErrorMetric(env, ctx, 'roam.report_pending');
    return json({ error: 'pending' }, 503, { 'retry-after': '5' });
  }
  if (!found.letter) {
    if (found.staleIndex) await clearStaleRoamIndex(env, id);
    return json({ error: 'missing' }, 404);
  }
  const ipRaw = req.headers.get('cf-connecting-ip') || 'local';
  const ip = await purposeHash(env, 'roam-report-ip', ipRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (countersAvailable(env)) {
    // 配置了 DO 时举报限频与单封计数/24 小时去重都走原子计数，跨 isolate 并发不丢计数
    const hour = Math.floor(nowSec / 3600);
    let r;
    try {
      r = await counterCall(env, 'roam-report-ip:' + ip, '/create/reserve', { hour, limit: ROAM_REPORT_LIMIT });
    } catch {
      bumpErrorMetric(env, ctx, 'roam.report_internal');
      return json({ error: 'internal' }, 503);
    }
    if (!r.ok) {
      bumpErrorMetric(env, ctx, 'roam.report_rate_limited');
      return json({ error: 'rate_limited' }, 429, {
        'retry-after': String(r.retryAfter || Math.max(1, (hour + 1) * 3600 - nowSec)),
      });
    }
    let rep;
    try {
      rep = await counterCall(env, 'roam-rep:' + id, '/report', { ipHash: ip, dedupe: 86400, retention: ROAM_TTL });
    } catch {
      // 举报计数失败时释放刚占用的 IP 限频名额，避免短暂故障后用户被误判为超限
      try { await counterCall(env, 'roam-report-ip:' + ip, '/create/release', { hour }); } catch { /* ignore */ }
      bumpErrorMetric(env, ctx, 'roam.report_internal');
      return json({ error: 'internal' }, 503);
    }
    if (rep && rep.already) return json({ ok: true, already: true });
    const count = Math.max(0, Number(rep && rep.count) || 0);
    // KV 镜像给后台列表展示（可能短暂滞后，真源在 DO）
    try {
      await env.LETTERS.put('roamrep:' + id,
        JSON.stringify({ count, lastAt: nowSec }),
        { expirationTtl: ROAM_TTL });
    } catch { /* ignore */ }
    return json({ ok: true, reports: count });
  }
  // 未绑定 DO 的本地/旧部署：KV 近似计数
  const bucket = 'rl:roamrep:' + ip + ':' + new Date().toISOString().slice(0, 13);
  const used = Number(await env.LETTERS.get(bucket)) || 0;
  if (used >= ROAM_REPORT_LIMIT) {
    bumpErrorMetric(env, ctx, 'roam.report_rate_limited');
    return json({ error: 'rate_limited' }, 429, { 'retry-after': '3600' });
  }
  const dedupeKey = 'roamrepip:' + id + ':' + ip;
  if (await env.LETTERS.get(dedupeKey)) return json({ ok: true, already: true });
  await env.LETTERS.put(dedupeKey, '1', { expirationTtl: 86400 });
  let count = 0;
  try {
    const rep = JSON.parse(await env.LETTERS.get('roamrep:' + id) || 'null');
    count = Math.max(0, Number(rep && rep.count) || 0);
  } catch { count = 0; }
  count++;
  await env.LETTERS.put('roamrep:' + id,
    JSON.stringify({ count, lastAt: nowSec }),
    { expirationTtl: ROAM_TTL });
  try {
    await env.LETTERS.put(bucket, String(used + 1), { expirationTtl: 3600 * 2 });
  } catch { /* ignore */ }
  return json({ ok: true, reports: count });
}

/* ---------- 读取 ----------
   限次信（maxViews）在 GET 交付正文时原子消费一次；不限次数的信不在这里累加，
   由前端展示后调用 /opened 上报。聊天预览抓取无法区分，因此限次信被 GET 就会扣减。 */
async function readLetter(id, req, env, ctx) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) {
    bumpErrorMetric(env, ctx, 'view.invalid_id');
    return json({ error: 'missing' }, 404);
  }
  if (meta.r) {
    bumpErrorMetric(env, ctx, 'view.revoked');
    return json({ error: 'revoked' }, 410);
  }

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) {
    bumpErrorMetric(env, ctx, 'view.expired');
    return json({ error: 'expired' }, 410);
  }

  let views = await currentViews(env, id, Number(await env.LETTERS.get('views:' + id)) || 0,
    meta.e ? Number(meta.e) + KEEP_AFTER_EXPIRY : 0);
  // 限次信（“只看一次”等）在服务端交付时原子消费：不再依赖前端事后调用 /opened，
  // 绕过页面直接反复 GET 也会消耗次数；/opened 对限次信不再累加，无法替别人刷掉次数。
  if (meta.m) {
    const consumed = await consumeView(env, id, meta, now);
    if (consumed.limit) {
      bumpErrorMetric(env, ctx, 'view.limit');
      return json({ error: 'limit' }, 410);
    }
    if (!consumed.ok) {
      bumpErrorMetric(env, ctx, 'view.internal');
      return json({ error: 'internal' }, 503);
    }
    views = consumed.views;
  }

  const head = { x: meta.x, t: meta.t, c: meta.c, e: meta.e, v: views, m: meta.m };
  return new Response(got.value, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'x-letter-meta': encodeURIComponent(JSON.stringify(head)),
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
    },
  });
}

/* 交付时消费一次打开：配置了 COUNTERS 时交给 view:<id> DO 串行判断与累加；
   没有 DO 时退回 KV 读改写 + isolate 内 pendingOpens 占位（近似）。 */
async function consumeView(env, id, meta, now) {
  const storedViews = Number(await env.LETTERS.get('views:' + id)) || 0;
  if (countersAvailable(env)) {
    let r = null;
    try {
      r = await counterCall(env, 'view:' + id, '/open', {
        base: storedViews,
        max: meta.m == null ? null : Number(meta.m),
        expiresAt: meta.e ? Number(meta.e) + KEEP_AFTER_EXPIRY : 0,
      });
    } catch {
      // 配置了原子计数却调不通时失败关闭（503），不再退回 KV 近似多放行一次
      return { ok: false };
    }
    if (!r) return { ok: false };
    if (r.limit) return { limit: true, views: Number(r.views) || 0 };
    if (!r.ok) return { ok: false };
    const next = Math.max(0, Number(r.views) || 0);
    await mirrorOpen(env, id, meta, next, now);
    return { ok: true, views: next };
  }
  const pending = pendingOpens.get(id) || 0;
  const views = storedViews + pending;
  if (meta.m && views >= meta.m) return { limit: true, views };
  const next = views + 1;
  pendingOpens.set(id, pending + 1);
  try {
    await mirrorOpen(env, id, meta, next, now);
    return { ok: true, views: next };
  } finally {
    const left = (pendingOpens.get(id) || 1) - 1;
    if (left > 0) pendingOpens.set(id, left); else pendingOpens.delete(id);
  }
}

/* 把原子计数结果镜像回 KV 与后台索引（列表展示用）；镜像失败不影响主流程 */
async function mirrorOpen(env, id, meta, next, now) {
  const vOpts = meta.e ? { expiration: meta.e + KEEP_AFTER_EXPIRY } : {};
  try { await env.LETTERS.put('views:' + id, String(next), vOpts); } catch { /* ignore */ }
  try {
    // 最近访问只写每封信的 admin:meta 与索引 metadata（a 字段）：
    // 不再写全局 admin:lastAccess 单键，避免并发打开时最后写入覆盖别人的时间
    const rec = await getAdminMeta(env, id, meta);
    if (rec) {
      rec.viewCount = next;
      rec.lastAccessAt = now;
      await saveAdminMeta(env, id, rec, keepFor(rec));
    }
  } catch { /* ignore */ }
}

/* ---------- 记一次打开 ----------
   由前端在信真正展示出来之后调用，所以密码错的尝试不会计数。
   同一 IP 每分钟最多上报 30 次，防止脚本刷打开次数烧掉“只看一次”。
   配置了 COUNTERS 时由 view:<id> Durable Object 串行计数，
   跨 isolate 并发也不会多记，“只看一次”以它为准；
   没有 DO 绑定时退回 KV 读改写 + isolate 内 pendingOpens 占位（近似值）。 */
async function openLetter(id, req, env, ctx) {
  const ip = await requestIpKey(env, req, 'open-ip');
  const sec = Math.floor(Date.now() / 1000);
  const bucket = 'rl:open:' + ip + ':' + Math.floor(sec / OPEN_WINDOW);
  const hits = Number(await env.LETTERS.get(bucket)) || 0;
  if (hits >= OPEN_LIMIT) {
    bumpErrorMetric(env, ctx, 'open.rate_limited');
    return json({ error: 'rate_limited' }, 429, { 'retry-after': String(OPEN_WINDOW - (sec % OPEN_WINDOW)) });
  }
  await env.LETTERS.put(bucket, String(hits + 1), { expirationTtl: OPEN_WINDOW * 2 });

  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) {
    bumpErrorMetric(env, ctx, 'open.invalid_id');
    return json({ error: 'missing' }, 404);
  }
  if (meta.r) {
    bumpErrorMetric(env, ctx, 'open.revoked');
    return json({ error: 'revoked' }, 410);
  }

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) {
    bumpErrorMetric(env, ctx, 'open.expired');
    return json({ error: 'expired' }, 410);
  }

  const storedViews = Number(await env.LETTERS.get('views:' + id)) || 0;

  // 限次信在 GET 交付时已原子消费，这里不再累加，避免重复计数或被人无凭证刷掉次数
  if (meta.m != null) {
    const views = await currentViews(env, id, storedViews, meta.e ? Number(meta.e) + KEEP_AFTER_EXPIRY : 0);
    if (views >= Number(meta.m)) {
      bumpErrorMetric(env, ctx, 'open.limit');
      return json({ error: 'limit' }, 410);
    }
    return json({ views, maxViews: meta.m, consumedAtDelivery: true });
  }

  if (countersAvailable(env)) {
    let r = null;
    try {
      r = await counterCall(env, 'view:' + id, '/open', {
        base: storedViews,
        max: meta.m == null ? null : Number(meta.m),
        expiresAt: meta.e ? Number(meta.e) + KEEP_AFTER_EXPIRY : 0,
      });
    } catch {
      bumpErrorMetric(env, ctx, 'open.internal');
      return json({ error: 'internal' }, 503);
    }
    if (!r) {
      bumpErrorMetric(env, ctx, 'open.internal');
      return json({ error: 'internal' }, 503);
    }
    if (r.limit) {
      bumpErrorMetric(env, ctx, 'open.limit');
      return json({ error: 'limit' }, 410);
    }
    if (!r.ok) return json({ error: 'internal' }, 503);
    const next = Math.max(0, Number(r.views) || 0);
    await mirrorOpen(env, id, meta, next, now);
    return json({ views: next, maxViews: meta.m });
  }

  // 未配置 DO 或 DO 异常的兜底：isolate 内占位收紧并发窗口，跨 isolate 仍为近似值
  // 必须在 await 之后再读 isolate 内的占位：并发请求同时读到旧值时，先到的那次已经占位
  const pending = pendingOpens.get(id) || 0;
  const views = storedViews + pending;
  if (meta.m && views >= meta.m) return json({ error: 'limit' }, 410);

  const next = views + 1;
  pendingOpens.set(id, pending + 1);
  try {
    await mirrorOpen(env, id, meta, next, now);
    return json({ views: next, maxViews: meta.m });
  } finally {
    const left = (pendingOpens.get(id) || 1) - 1;
    if (left > 0) pendingOpens.set(id, left); else pendingOpens.delete(id);
  }
}

/* ---------- 撤回 ---------- */
async function revokeLetter(id, req, env, ctx) {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return json({ error: 'too_large' }, 413);
  const body = parsed.body;
  const key = body && String(body.key || '');
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) {
    bumpErrorMetric(env, ctx, 'revoke.invalid_id');
    return json({ error: 'missing' }, 404);
  }
  if (!(await ownerMatches(key, got.metadata.o))) {
    bumpErrorMetric(env, ctx, 'revoke.forbidden');
    return json({ error: 'forbidden' }, 403);
  }

  const opts = { metadata: { ...got.metadata, r: 1 } };
  // 永久的信撤回后也要有个清理期限，不然会一直留在 KV 里
  const keepExp = (got.metadata.e || Math.floor(Date.now() / 1000)) + KEEP_AFTER_EXPIRY;
  opts.expiration = keepExp;
  await env.LETTERS.put('letter:' + id, got.value, opts);
  // 撤回后不再保留聊天预览摘要，避免短链预览继续露出收件人/署名/正文
  try { await env.LETTERS.delete('meta:' + id); } catch { /* ignore */ }
  try { await syncAdminRevoked(env, id, got.metadata, keepExp); } catch { /* ignore */ }
  return json({ ok: true });
}

/* ---------- 管理 ---------- */
async function manageLetter(id, req, env, ctx) {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return json({ error: 'too_large' }, 413);
  const body = parsed.body;
  const key = body && typeof body.key === 'string' ? body.key : '';
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) {
    bumpErrorMetric(env, ctx, 'manage.invalid_id');
    return json({ error: 'missing' }, 404);
  }
  if (!(await ownerMatches(key, got.metadata.o))) {
    bumpErrorMetric(env, ctx, 'manage.forbidden');
    return json({ error: 'forbidden' }, 403);
  }

  const kvViews = Number(await env.LETTERS.get('views:' + id)) || 0;
  const views = await currentViews(env, id, kvViews,
    got.metadata.e ? Number(got.metadata.e) + KEEP_AFTER_EXPIRY : 0);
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

/* ---------- 管理员认证 ---------- */

/* 管理员密码只接受带独立随机盐的 PBKDF2 哈希：
   pbkdf2-sha256$<迭代次数>$<salt b64url>$<hash b64url>
   旧版无盐 SHA-256 兼容路径已移除：格式不认识时按未配置处理（登录 503），不会退回弱哈希。 */
const ADMIN_ROLES = ['viewer', 'moderator', 'admin'];
const ADMIN_ROLE_RANK = { viewer: 1, moderator: 2, admin: 3 };
const ADMIN_ROLE_NAMES = { viewer: '只读', moderator: '审核', admin: '管理员' };
const ADMIN_USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{1,31}$/;
const ADMIN_PASSWORD_MIN = 8;

function validAdminPasswordHash(stored) {
  if (!stored || typeof stored !== 'string') return null;
  const raw = stored.trim();
  if (!raw.toLowerCase().startsWith('pbkdf2-sha256$')) return null;
  const parts = raw.split('$');
  if (parts.length !== 4) return null;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 100000) {
    // Cloudflare Workers WebCrypto 的 PBKDF2 迭代次数上限为 10 万，超过会抛错按未配置处理
    return null;
  }
  let salt;
  try { salt = b64uToBytes(parts[2]); } catch { return null; }
  if (!salt.length || salt.length > 64) return null;
  return { iterations, salt, hash: parts[3] };
}

async function verifyAdminHash(stored, password) {
  const parsed = validAdminPasswordHash(stored);
  if (!parsed) return { configured: false, ok: false };
  let calc;
  try {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(String(password || '')), 'PBKDF2', false, ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: parsed.salt, iterations: parsed.iterations, hash: 'SHA-256' }, key, 256
    );
    calc = bufToB64u(new Uint8Array(bits));
  } catch {
    return { configured: false, ok: false };
  }
  return { configured: true, ok: timingSafeEqual(calc, parsed.hash) };
}

async function hashAdminPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = 100000;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256
  );
  return 'pbkdf2-sha256$' + iterations + '$' + bufToB64u(salt) + '$' + bufToB64u(new Uint8Array(bits));
}

async function verifyAdminPassword(env, password) {
  return verifyAdminHash(env.ADMIN_PASSWORD_HASH, password);
}

/* ---------- 多管理员（KV admins:<username>） ----------
   admins:<username> = { u, role, hash, createdAt, updatedAt }
   兼容原有单管理员 ADMIN_PASSWORD_HASH（视为用户名 admin、角色 admin）。
   角色：viewer 只读 / moderator 可审核、备注、标风险 / admin 全部（含撤回、清理、导出、批量、管理员管理）。 */
async function adminAccount(env, username) {
  const name = String(username || '').trim().toLowerCase();
  if (!ADMIN_USERNAME_RE.test(name)) return null;
  const raw = await env.LETTERS.get('admins:' + name);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== 'object') return null;
    return {
      user: name,
      role: ADMIN_ROLES.includes(rec.role) ? rec.role : 'viewer',
      hash: typeof rec.hash === 'string' ? rec.hash : '',
      createdAt: Number(rec.createdAt) || null,
      updatedAt: Number(rec.updatedAt) || null,
    };
  } catch { return null; }
}

async function listAdminAccounts(env) {
  const out = [];
  let cursor;
  for (let pages = 0; pages < 10; pages++) {
    const res = await env.LETTERS.list({ prefix: 'admins:', limit: 100, cursor });
    for (const k of (res && res.keys) || []) {
      const rec = await adminAccount(env, k.name.slice('admins:'.length));
      if (rec) out.push({ user: rec.user, role: rec.role, createdAt: rec.createdAt, updatedAt: rec.updatedAt });
    }
    if (!res || res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  out.sort((a, b) => a.user.localeCompare(b.user));
  return out;
}

async function adminAuthConfigured(env) {
  if (validAdminPasswordHash(env.ADMIN_PASSWORD_HASH)) return true;
  const res = await env.LETTERS.list({ prefix: 'admins:', limit: 1 });
  return !!(res && res.keys && res.keys.length);
}

/* 用户不存在 / 用户名非法时也跑一次同成本的 PBKDF2，避免通过响应时间枚举账号 */
async function dummyAdminVerify(env, password) {
  const parsed = validAdminPasswordHash(env && env.ADMIN_PASSWORD_HASH);
  const iters = parsed ? parsed.iterations : 100000;
  const hash = 'pbkdf2-sha256$' + iters + '$' + 'AAAAAAAAAAAAAAAAAAAAAA' + '$' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  await verifyAdminHash(hash, password).catch(() => {});
}

/* 统一认证入口：username 为空时走原有 env 单管理员；填写时查 KV 多管理员，
   不存在或格式不合法时仍跑一次等量 PBKDF2，避免通过响应时间枚举用户名。 */
async function authenticateAdmin(env, username, password) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) {
    const v = await verifyAdminPassword(env, password);
    if (!v.configured) {
      // 纯 KV 多管理员场景下空用户名也跑一次等价耗时，避免与存在账号的耗时不同
      if ((await adminAuthConfigured(env))) await dummyAdminVerify(env, password);
    }
    return { ...v, user: 'admin', role: 'admin', kv: false };
  }
  if (!ADMIN_USERNAME_RE.test(name)) {
    await dummyAdminVerify(env, password);
    return { configured: await adminAuthConfigured(env), ok: false };
  }
  const acct = await adminAccount(env, name);
  if (acct) {
    const v = await verifyAdminHash(acct.hash, password);
    return { configured: true, ok: !!v.ok, user: acct.user, role: acct.role, kv: true };
  }
  if (name === 'admin' && validAdminPasswordHash(env.ADMIN_PASSWORD_HASH)) {
    const v = await verifyAdminPassword(env, password);
    return { ...v, user: 'admin', role: 'admin', kv: false };
  }
  await dummyAdminVerify(env, password);
  return { configured: await adminAuthConfigured(env), ok: false };
}

function adminSessionSecret(env) {
  const raw = env && env.ADMIN_SESSION_SECRET;
  return typeof raw === 'string' ? raw.trim() : '';
}

async function sessionKey(env) {
  // 会话签名必须使用独立的 ADMIN_SESSION_SECRET，不再回退到 ADMIN_PASSWORD_HASH：
  // 纯 KV 多管理员没有 env 哈希时会拿不到密钥，宁可 503 也不能用密码哈希兼职或被伪造。
  const secret = adminSessionSecret(env);
  if (!secret) return null;
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('shuxin-admin-session:' + secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function signSession(env, expTs, user = 'admin', role = 'admin', kvAccount = false) {
  const key = await sessionKey(env);
  if (!key) throw new Error('admin_unconfigured');
  const body = { e: expTs, n: randomHex(8), u: user, r: role };
  if (kvAccount) body.k = 1;
  const payload = bufToB64u(new TextEncoder().encode(JSON.stringify(body)));
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return payload + '.' + bufToB64u(new Uint8Array(mac));
}

function decodeSessionPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64uToBytes(token.slice(0, dot))));
  } catch {
    return null;
  }
}

/* 返回 { user, role } 表示会话有效，否则返回 null */
async function verifySession(env, token) {
  if (!token || typeof token !== 'string') return null;
  const key = await sessionKey(env);
  if (!key) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  if (!timingSafeEqual(sig, bufToB64u(mac))) return null;
  const obj = decodeSessionPayload(token);
  if (!obj || typeof obj.e !== 'number' || !(obj.e > Math.floor(Date.now() / 1000))) return null;
  if (typeof obj.n !== 'string' || !/^[a-f0-9]{8,32}$/.test(obj.n)) return null;
  // 退出登录时把 nonce 写入注销名单，旧 token 在自然过期前也会被拒绝
  if (await env.LETTERS.get('admin:revoked:' + obj.n)) return null;
  // 旧会话令牌没有 u/r 字段，按单管理员 admin 处理
  let user = typeof obj.u === 'string' && ADMIN_USERNAME_RE.test(obj.u) ? obj.u : 'admin';
  let role = ADMIN_ROLES.includes(obj.r) ? obj.r : 'admin';
  if (obj.k === 1) {
    // KV 多管理员：每次校验都以当前记录为准，删除账号或调整角色立即生效
    const acct = await adminAccount(env, user);
    if (!acct) return null;
    role = acct.role;
  }
  return { user, role };
}

async function revokeSession(env, token) {
  const obj = decodeSessionPayload(token);
  if (!obj || typeof obj.n !== 'string' || !/^[a-f0-9]{8,32}$/.test(obj.n)) return;
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(60, Math.min(ADMIN_SESSION_TTL, (Number(obj.e) || now + ADMIN_SESSION_TTL) - now));
  await env.LETTERS.put('admin:revoked:' + obj.n, '1', { expirationTtl: ttl });
}

function getCookie(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

async function adminSession(req, env) {
  return verifySession(env, getCookie(req, ADMIN_COOKIE));
}
async function isAdmin(req, env) {
  return !!(await adminSession(req, env));
}
function roleAtLeast(role, min) {
  return (ADMIN_ROLE_RANK[role] || 0) >= (ADMIN_ROLE_RANK[min] || 99);
}

/* 会话 nonce 用于按会话做操作冷却（导出 / 批量）；无 nonce 时退化为 anon */
function sessionNonce(req) {
  const obj = decodeSessionPayload(getCookie(req, ADMIN_COOKIE));
  return obj && typeof obj.n === 'string' && /^[a-f0-9]{8,32}$/.test(obj.n) ? obj.n : 'anon';
}

function adminCooldownSec(env, key, fallback) {
  const raw = env && env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/* 返回 0 表示放行（并记下本次时间），否则返回还需等待的秒数 */
async function adminCooldown(env, kind, nonce, sec) {
  if (!(sec > 0)) return 0;
  const key = 'admin:cd:' + kind + ':' + nonce;
  const prev = Number(await env.LETTERS.get(key)) || 0;
  const now = Date.now();
  const wait = Math.ceil((prev + sec * 1000 - now) / 1000);
  if (prev && wait > 0) return wait;
  // Cloudflare KV 要求 expirationTtl 至少 60 秒；冷却判断本身用存入的时间戳计算，
  // 键多留几十秒不影响冷却语义，也避免 30 秒/5 秒冷却直接写入失败。
  await env.LETTERS.put(key, String(now), { expirationTtl: Math.max(60, Math.ceil(sec)) });
  return 0;
}

function adminCookie(value, maxAge, req) {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return ADMIN_COOKIE + '=' + value + '; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure;
}

/* ---------- 审计日志 ----------
   写入失败自动重试一次，并返回是否成功：
   普通操作可以"先操作、后记日志"，导出与物理清理这类合规敏感操作由调用方检查返回值。 */
async function auditWrite(env, entry, keyOverride) {
  const now = Date.now();
  const id = randomHex(6);
  const detail = String(entry.detail || '').slice(0, AUDIT_DETAIL_MAX);
  const actor = typeof entry.actor === 'string' && entry.actor ? entry.actor.slice(0, 32) : 'admin';
  const rec = {
    id,
    letterId: entry.letterId || '',
    action: entry.action,
    result: entry.result || 'ok',
    admin: actor,
    time: Math.floor(now / 1000),
    timeIso: new Date(now).toISOString(),
    detail,
  };
  const key = keyOverride || ('audit:' + String(9999999999999 - now).padStart(13, '0') + ':' + id);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await env.LETTERS.put(key, JSON.stringify(rec), {
        // 列表要用的摘要字段直接放进 KV metadata，列表页不用逐条 GET 正文
        metadata: { i: rec.id, l: rec.letterId, a: rec.action, t: rec.time, r: rec.result, d: detail },
        expirationTtl: ADMIN_AUDIT_TTL,
      });
      return key;
    } catch { /* ignore */ }
  }
  return null;
}
async function audit(env, entry) {
  return !!(await auditWrite(env, entry));
}

const adminLoginChains = new Map();

async function adminLoginAttempt(req, env, ctx, body, username, password, ipHash) {
  const failKey = 'admin:fail:' + ipHash;
  const now = Math.floor(Date.now() / 1000);

  if (!(await adminAuthConfigured(env))) {
    return adminJson({ error: 'admin_disabled' }, 503);
  }
  if (!adminSessionSecret(env)) {
    return adminJson({ error: 'admin_unconfigured', message: '后台未配置 ADMIN_SESSION_SECRET，已拒绝登录' }, 503);
  }

  const limitedReply = async wait => {
    bumpErrorMetric(env, ctx, 'admin_login.rate_limited');
    return adminJson({ error: 'rate_limited', retryAfter: Math.max(1, wait) }, 429, { 'retry-after': String(Math.max(1, wait)) });
  };

  let attempt = null;
  const useDo = countersAvailable(env);
  if (useDo) {
    // 配置了 Durable Object 时由 login:<ipHash> 对象串行发放尝试额度，跨 isolate 并发也不能绕过
    try {
      attempt = await counterCall(env, 'login:' + ipHash, '/login/begin', { limit: ADMIN_FAIL_LIMIT, window: ADMIN_FAIL_WINDOW });
    } catch {
      bumpErrorMetric(env, ctx, 'admin_login.internal');
      return adminJson({ error: 'internal' }, 503);
    }
    if (attempt && attempt.limited) {
      // 同一锁定窗口只写一条审计，避免被持续尝试刷爆审计日志
      if (attempt.first) {
        await audit(env, { action: 'admin_login_failed', result: 'rate_limited', detail: ipHash.slice(0, 8), actor: username || 'admin' });
      }
      return limitedReply(attempt.wait || ADMIN_FAIL_WINDOW);
    }
  } else {
    // 没有 DO 的本地/旧部署：KV 计数 + isolate 内按 IP 串行，至少挡住同实例并发；
    // 每次尝试都先占用一次计数，成功后清零。
    let rec = null;
    try {
      const raw = await env.LETTERS.get(failKey);
      if (raw) rec = JSON.parse(raw);
    } catch { /* ignore */ }
    if (now >= Number(rec && rec.until || 0)) rec = null;
    if (rec && Number(rec.n) >= ADMIN_FAIL_LIMIT) {
      if (!rec.logged) {
        rec.logged = true;
        try { await env.LETTERS.put(failKey, JSON.stringify(rec), { expirationTtl: ADMIN_FAIL_WINDOW }); } catch { /* ignore */ }
        await audit(env, { action: 'admin_login_failed', result: 'rate_limited', detail: ipHash.slice(0, 8), actor: username || 'admin' });
      }
      return limitedReply(Math.max(1, Number(rec.until) - now));
    }
    const n = (rec ? Number(rec.n) || 0 : 0) + 1;
    const next = { n, until: now + ADMIN_FAIL_WINDOW, logged: false };
    try { await env.LETTERS.put(failKey, JSON.stringify(next), { expirationTtl: ADMIN_FAIL_WINDOW }); } catch { /* ignore */ }
    attempt = { limited: false, n, limit: ADMIN_FAIL_LIMIT, fallback: next };
  }

  const v = await authenticateAdmin(env, username, password);
  if (!v.configured) return adminJson({ error: 'admin_disabled' }, 503);

  if (!v.ok) {
    bumpErrorMetric(env, ctx, 'admin_login.failed');
    const n = Number(attempt && attempt.n) || 1;
    // 只在首次失败与达到锁定阈值时写审计，防止批量撞库把审计日志写爆
    if (n === 1 || n >= ADMIN_FAIL_LIMIT) {
      await audit(env, { action: 'admin_login_failed', result: 'denied', detail: ipHash.slice(0, 8), actor: username || 'admin' });
    }
    return adminJson({ error: 'bad_credentials' }, 401);
  }

  if (useDo) {
    try { await counterCall(env, 'login:' + ipHash, '/login/reset', {}); } catch { /* ignore */ }
  } else {
    try { await env.LETTERS.delete(failKey); } catch { /* ignore */ }
  }
  const exp = now + ADMIN_SESSION_TTL;
  let token;
  try {
    token = await signSession(env, exp, v.user, v.role, !!v.kv);
  } catch {
    return adminJson({ error: 'admin_unconfigured' }, 503);
  }
  await audit(env, { action: 'admin_login_success', result: 'ok', actor: v.user });
  return adminJson({ ok: true, expiresAt: exp, user: v.user, role: v.role, roleName: ADMIN_ROLE_NAMES[v.role] || v.role }, 200, {
    'set-cookie': adminCookie(token, ADMIN_SESSION_TTL, req),
  });
}

async function adminLogin(req, env, ctx) {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return adminJson({ error: 'too_large' }, 413);
  const body = parsed.body;
  const password = body && typeof body.password === 'string' ? body.password : '';
  const username = body && typeof body.username === 'string' ? body.username.trim().slice(0, 64) : '';
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const ipHash = await purposeHash(env, 'admin-ip', ip);
  // 同一 IP 的登录尝试在 isolate 内排队，缩小 KV 回退路径上的并发窗口；DO 路径另有原子计数
  const prev = adminLoginChains.get(ipHash) || Promise.resolve();
  const run = prev.then(() => adminLoginAttempt(req, env, ctx, body, username, password, ipHash));
  const tail = run.then(() => { }, () => { });
  adminLoginChains.set(ipHash, tail);
  tail.then(() => { if (adminLoginChains.get(ipHash) === tail) adminLoginChains.delete(ipHash); });
  return run;
}

async function adminListAdmins(env) {
  return adminJson({
    items: await listAdminAccounts(env),
    envAdmin: !!validAdminPasswordHash(env.ADMIN_PASSWORD_HASH),
    roles: ADMIN_ROLES.map(r => ({ id: r, name: ADMIN_ROLE_NAMES[r] || r })),
  });
}

async function adminSaveAdmin(req, env, actor) {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return adminJson({ error: 'too_large' }, 413);
  const body = parsed.body || {};
  const username = String(body.username || '').trim().toLowerCase();
  const role = String(body.role || '').trim();
  const password = typeof body.password === 'string' ? body.password : '';
  if (!ADMIN_USERNAME_RE.test(username)) return adminJson({ error: 'bad_username' }, 400);
  if (!ADMIN_ROLES.includes(role)) return adminJson({ error: 'bad_role' }, 400);
  const existing = await adminAccount(env, username);
  if (!existing && password.length < ADMIN_PASSWORD_MIN) return adminJson({ error: 'password_too_short', min: ADMIN_PASSWORD_MIN }, 400);
  if (existing && password && password.length < ADMIN_PASSWORD_MIN) return adminJson({ error: 'password_too_short', min: ADMIN_PASSWORD_MIN }, 400);
  const now = Math.floor(Date.now() / 1000);
  const hash = password ? await hashAdminPassword(password) : existing.hash;
  if (!validAdminPasswordHash(hash)) return adminJson({ error: 'bad_password_hash' }, 400);
  const rec = { u: username, role, hash, createdAt: existing && existing.createdAt || now, updatedAt: now };
  await env.LETTERS.put('admins:' + username, JSON.stringify(rec));
  await audit(env, { action: existing ? 'admin_updated' : 'admin_created', result: 'ok', actor, detail: username + ' ' + role });
  return adminJson({ ok: true, user: username, role });
}

async function adminDeleteAdmin(username, env, actor, currentUser) {
  const name = String(username || '').trim().toLowerCase();
  const existing = await adminAccount(env, name);
  if (!existing) return adminJson({ error: 'not_found' }, 404);
  if (name === String(currentUser || '').toLowerCase()) return adminJson({ error: 'cannot_delete_self' }, 400);
  const accounts = await listAdminAccounts(env);
  if (accounts.length <= 1 && !validAdminPasswordHash(env.ADMIN_PASSWORD_HASH)) {
    return adminJson({ error: 'last_admin' }, 400);
  }
  await env.LETTERS.delete('admins:' + name);
  await audit(env, { action: 'admin_deleted', result: 'ok', actor, detail: name });
  return adminJson({ ok: true });
}

/* ---------- 后台页面 ---------- */
function adminHtml(html, status, nonce) {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...ADMIN_HEADERS,
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; " +
        "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

async function deliverAdminPage(req, env) {
  const nonce = bufToB64u(crypto.getRandomValues(new Uint8Array(16)));
  if (!(await isAdmin(req, env))) return adminHtml(loginPage(nonce), 401, nonce);
  return adminHtml(adminPage(nonce), 200, nonce);
}

/* ---------- 后台 API 的数据整形 ---------- */
function letterStatus(rec, views, letterMeta) {
  const now = Math.floor(Date.now() / 1000);
  if ((letterMeta && letterMeta.r) || rec.revoked) return 'revoked';
  if (rec.expiresAt && now > rec.expiresAt) return 'expired';
  if (rec.maxViews && views >= rec.maxViews) return 'limit';
  return 'normal';
}

function publicRow(rec, views) {
  return {
    id: rec.id,
    createdAt: rec.createdAt,
    createdAtIso: rec.createdAtIso,
    expiresAt: rec.expiresAt,
    encrypted: !!rec.locked,
    theme: rec.customTheme ? 'custom' : rec.theme,
    customTheme: !!rec.customTheme,
    to: rec.locked ? '' : rec.to,
    from: rec.locked ? '' : rec.from,
    snippet: rec.locked ? '' : rec.snippet,
    viewCount: views,
    maxViews: rec.maxViews,
    revoked: !!rec.revoked,
    status: letterStatus(rec, views),
    risk: rec.risk || 'none',
    adminNote: rec.adminNote || '',
    flaggedAt: rec.flaggedAt || null,
    reviewedAt: rec.reviewedAt || null,
    updatedAt: rec.updatedAt || null,
    lastAccessAt: rec.lastAccessAt || null,
  };
}

/* 列表/导出优先直接用索引 metadata 组装展示行，避免逐封 GET admin:meta:<id>。
   旧索引 metadata 没有 n（备注）字段时回退读 admin:meta，保证旧记录展示不缺失。 */
async function adminRowFromIndex(env, id, m) {
  if (m && m.n !== undefined) {
    const rec = {
      id,
      createdAt: Number(m.c) || 0,
      expiresAt: m.e == null ? null : Number(m.e),
      revoked: !!m.r,
      locked: !!m.x,
      theme: m.t || 'leaves',
      customTheme: !!m.p,
      to: m.to || '',
      from: m.f || '',
      snippet: m.s || '',
      viewCount: Number(m.v) || 0,
      maxViews: m.m == null ? null : Number(m.m),
      risk: m.risk || 'none',
      adminNote: typeof m.n === 'string' ? m.n : '',
      flaggedAt: Number(m.fa) || null,
      reviewedAt: Number(m.rv) || null,
      updatedAt: Number(m.ua) || null,
      lastAccessAt: Number(m.a) || null,
      ipHash: null,
      userAgentHash: null,
      createdAtIso: Number(m.c) ? new Date(Number(m.c) * 1000).toISOString() : null,
    };
    let views = Number(m.v) || 0;
    if (m.v === undefined || m.v === null) views = Number(await env.LETTERS.get('views:' + id)) || 0;
    return publicRow(rec, views);
  }
  let rec = null;
  const raw = await env.LETTERS.get('admin:meta:' + id);
  if (raw) { try { rec = normalizeAdminMeta(JSON.parse(raw), id); } catch { /* ignore */ } }
  if (!rec) {
    rec = defaultAdminMeta(id, {
      c: m && m.c, e: m && m.e, x: m && m.x, t: m && m.t, r: m && m.r,
      to: m && m.to, f: m && m.f, s: m && m.s, m: m && m.m,
    }, null);
  }
  if (m && m.p === 1) rec.customTheme = true;
  if (m && m.r) rec.revoked = true;
  const views = m && m.v !== undefined && m.v !== null
    ? Number(m.v) || 0
    : (Number(await env.LETTERS.get('views:' + id)) || 0);
  return publicRow(rec, views);
}

/* 列表、导出共用同一套筛选参数，保证“导出当前筛选结果”与页面所见一致 */
function parseAdminFilter(sp) {
  const enc = sp.get('encrypted') != null ? sp.get('encrypted') : (sp.get('enc') || '');
  const revRaw = String(sp.get('reviewed') || '').trim().toLowerCase();
  const reviewed = ['1', 'yes', 'true', 'reviewed'].includes(revRaw)
    ? '1'
    : (['0', 'no', 'false', 'unreviewed'].includes(revRaw) ? '0' : '');
  return {
    q: normalizeBody(sp.get('q') || '').trim().toLowerCase().slice(0, 64),
    to: normalizeName(sp.get('to') || '').toLowerCase().slice(0, 32),
    from: normalizeName(sp.get('from') || '').toLowerCase().slice(0, 32),
    theme: normalizeBody(sp.get('theme') || '').trim().slice(0, 24),
    enc: String(enc || '').slice(0, 4),
    status: (sp.get('status') || '').trim().slice(0, 24),
    risk: (sp.get('risk') || '').trim().slice(0, 24),
    reviewed,
    reviewedSince: Number(sp.get('reviewedSince')) || 0,
    reviewedUntil: Number(sp.get('reviewedUntil')) || 0,
    since: Number(sp.get('since')) || 0,
    until: Number(sp.get('until')) || 0,
  };
}

/* 把生效的筛选条件压成一行，写进导出审计；导出与列表共用 parseAdminFilter */
function describeAdminFilter(f) {
  const parts = [];
  if (f.q) parts.push('q=' + f.q);
  if (f.to) parts.push('to=' + f.to);
  if (f.from) parts.push('from=' + f.from);
  if (f.theme) parts.push('theme=' + f.theme);
  if (f.enc !== '') parts.push('enc=' + f.enc);
  if (f.status) parts.push('status=' + f.status);
  if (f.risk) parts.push('risk=' + f.risk);
  if (f.reviewed !== '') parts.push('reviewed=' + f.reviewed);
  if (f.reviewedSince) parts.push('reviewedSince=' + f.reviewedSince);
  if (f.reviewedUntil) parts.push('reviewedUntil=' + f.reviewedUntil);
  if (f.since) parts.push('since=' + f.since);
  if (f.until) parts.push('until=' + f.until);
  return parts.join('&');
}

/* 旧索引 metadata 可能没有 rv，筛选已审核时间时再读一次后台记录兜底 */
async function reviewedAtOf(env, id, m) {
  if (m.rv !== undefined && m.rv !== null) return Number(m.rv) || 0;
  const raw = await env.LETTERS.get('admin:meta:' + id);
  if (!raw) return 0;
  try { return Number(JSON.parse(raw).reviewedAt) || 0; } catch { return 0; }
}

async function adminEntryMatches(env, id, m, f, now) {
  if (f.theme) {
    const isCustom = m.p === 1 || m.p === true || !!m.customTheme;
    if (f.theme === 'custom') {
      if (!isCustom) return false;
    } else if (isCustom || m.t !== f.theme) {
      return false;
    }
  }
  if (f.enc !== '' && String(m.x || 0) !== f.enc) return false;
  if (f.risk && (m.risk || 'none') !== f.risk) return false;
  if (f.to && !normalizeName(m.to || '').toLowerCase().includes(f.to)) return false;
  if (f.from && !normalizeName(m.f || '').toLowerCase().includes(f.from)) return false;
  if (f.q) {
    const hay = [id, normalizeName(m.to || ''), normalizeName(m.f || ''), normalizeSnippet(m.s || '')].join(' ').toLowerCase();
    if (!hay.includes(f.q)) return false;
  }
  if (f.reviewed !== '' || f.reviewedSince || f.reviewedUntil) {
    const rv = await reviewedAtOf(env, id, m);
    if (f.reviewed === '1' && !rv) return false;
    if (f.reviewed === '0' && rv) return false;
    if (f.reviewedSince && !(rv >= f.reviewedSince)) return false;
    if (f.reviewedUntil && !(rv <= f.reviewedUntil)) return false;
  }
  if (f.since && !(Number(m.c) >= f.since)) return false;
  if (f.until && !(Number(m.c) <= f.until)) return false;
  if (f.status) {
    // 与列表/导出里的 letterStatus 保持同一优先级：撤回 > 过期 > 次数用完 > 正常
    let st;
    if (m.r) st = 'revoked';
    else if (m.e && now > m.e) st = 'expired';
    else if (m.m) {
      // 优先用索引 metadata 里的近似打开次数（打开上报会同步写回）；旧索引缺 v 才回退读键
      const v = m.v !== undefined && m.v !== null
        ? Number(m.v) || 0
        : (Number(await env.LETTERS.get('views:' + id)) || 0);
      st = v >= m.m ? 'limit' : 'normal';
    } else st = 'normal';
    if (st !== f.status) return false;
  }
  return true;
}

async function adminListLetters(env, url, ctx, readonly = false) {
  const indexing = readonly ? await backfillStatus(env) : await ensureAdminBoot(env, ctx);
  const sp = url.searchParams;
  const limitRaw = Number(sp.get('limit'));
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20));
  const f = parseAdminFilter(sp);
  const now = Math.floor(Date.now() / 1000);

  let cursorIn = sp.get('cursor') || undefined;
  let nextCursor = null;
  const collected = [];
  let pages = 0;

  // 每次只取还差的条数，cursor 才能精确停在已消费的位置，不丢不重。
  // 筛选在内存里做，条件稀疏时一页可能要多扫几段索引；最多扫 MAX_SCAN_PAGES 段，
  // 没凑满也把 nextCursor 带回去，下一次请求接着扫，不会跳过未检查的记录。
  while (collected.length < limit && pages < MAX_SCAN_PAGES) {
    const pageSize = Math.max(1, limit - collected.length);
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', limit: pageSize, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      if (collected.length >= limit) break;
      const m = k.metadata || {};
      const id = m.i || k.name.split(':').pop();
      if (!id) continue;
      if (!(await adminEntryMatches(env, id, m, f, now))) continue;
      collected.push({ id, m });
    }
    // 索引已经到底（或 KV 没给游标）就明确结束，避免客户端拿旧游标原地打转
    if (!res || res.list_complete || !res.cursor) { nextCursor = null; break; }
    nextCursor = res.cursor;
    if (collected.length >= limit) break;
    cursorIn = res.cursor;
  }

  // 扫满 MAX_SCAN_PAGES 段仍未凑满一页：本页记录不完整，但 nextCursor 会接着扫，明确告知前端
  const scanCapped = pages >= MAX_SCAN_PAGES && !!nextCursor && collected.length < limit;
  const items = await Promise.all(collected.map(({ id, m }) => adminRowFromIndex(env, id, m)));

  return adminJson({ items, nextCursor, scanCapped, indexing, scannedPages: pages, backfill: await backfillStatus(env) });
}

/* ---------- 导出（JSON / CSV） ----------
   只导出元数据与后台字段，不导出正文、照片和密文；筛选条件与列表一致。
   单次最多 1000 条，超出会标 truncated。 */
function toIso(sec) {
  return sec ? new Date(Number(sec) * 1000).toISOString() : null;
}

/* 限制并发的小工具：导出时逐条 await KV 太慢，并发太高又容易打满限制 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  // 防止 Excel 把用户内容当公式执行
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* 导出审计带上生效的筛选条件；条件太长放不进 detail 时写哈希并另存一条条件记录 */
async function auditExport(env, format, count, truncated, filterDesc, readonly = false) {
  const base = 'format=' + format + ' count=' + count + (truncated ? ' truncated=1' : '');
  let detail;
  if (!filterDesc) {
    detail = base + ' filters=none';
  } else {
    const full = base + ' filters=' + filterDesc;
    if (full.length <= AUDIT_DETAIL_MAX) {
      detail = full;
    } else {
      const hash = (await sha256hex(filterDesc)).slice(0, 16);
      if (!readonly) {
        try {
          await env.LETTERS.put('exportfilter:' + hash, filterDesc, { expirationTtl: ADMIN_AUDIT_TTL });
        } catch {
          return false;
        }
      }
      detail = base + ' filter_hash=' + hash + ' filters_len=' + filterDesc.length;
    }
  }
  if (readonly) return true;
  return audit(env, { action: 'data_exported', result: 'ok', detail });
}

async function adminExport(env, url, nonce, actor = 'admin', readonly = false) {
  const sp = url.searchParams;
  const format = (sp.get('format') || 'json').toLowerCase();
  if (format !== 'json' && format !== 'csv') {
    if (!readonly) await audit(env, { actor, 
      action: 'data_exported',
      result: 'rejected',
      detail: ('bad_format=' + format.slice(0, 24)).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error: 'bad_format' }, 400);
  }
  const f = parseAdminFilter(sp);
  const filterDesc = describeAdminFilter(f);
  const now = Math.floor(Date.now() / 1000);

  // 同一会话导出冷却：避免会话泄露后短时间反复拉取元数据
  const wait = readonly ? 0 : await adminCooldown(
    env, 'export', nonce || 'anon',
    adminCooldownSec(env, 'ADMIN_EXPORT_COOLDOWN', ADMIN_EXPORT_COOLDOWN)
  );
  if (wait > 0) {
    await audit(env, { actor, 
      action: 'data_exported',
      result: 'rate_limited',
      detail: ('format=' + format + ' retry_after=' + wait + ' filters=' + (filterDesc || 'none')).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error: 'rate_limited', retryAfter: wait }, 429, { 'retry-after': String(wait) });
  }

  let cursorIn;
  let pages = 0;
  let truncated = false;
  let listComplete = false;
  const entries = [];
  while (entries.length < EXPORT_MAX && pages < 50) {
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', limit: 1000, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      if (entries.length >= EXPORT_MAX) { truncated = true; break; }
      const m = k.metadata || {};
      const id = m.i || k.name.split(':').pop();
      if (!id) continue;
      if (!(await adminEntryMatches(env, id, m, f, now))) continue;
      entries.push({ id, m });
    }
    if (entries.length >= EXPORT_MAX) {
      // 刚好凑满上限但列表还有后续：文件只含前 N 条，必须标截断
      if (!res || !res.list_complete) truncated = true;
      break;
    }
    if (!res || res.list_complete || !res.cursor) { listComplete = true; break; }
    cursorIn = res.cursor;
    if (!cursorIn) { listComplete = true; break; }
  }
  // 扫满 50 页仍未扫完列表（且没凑满上限）同样属于截断，不能声称完整
  if (!listComplete && entries.length < EXPORT_MAX) truncated = true;

  const rows = await mapLimit(entries, 10, async ({ id, m }) => {
    const r = await adminRowFromIndex(env, id, m);
    return {
      id: r.id,
      createdAt: toIso(r.createdAt),
      expiresAt: toIso(r.expiresAt),
      status: r.status,
      encrypted: r.encrypted,
      theme: r.theme,
      to: r.to,
      from: r.from,
      snippet: r.snippet,
      viewCount: r.viewCount,
      maxViews: r.maxViews,
      risk: r.risk,
      adminNote: r.adminNote,
      flaggedAt: toIso(r.flaggedAt),
      reviewedAt: toIso(r.reviewedAt),
      lastAccessAt: toIso(r.lastAccessAt),
      updatedAt: toIso(r.updatedAt),
      revoked: r.revoked,
    };
  });

  const exportAudited = await auditExport(env, format, rows.length, truncated, filterDesc, readonly);
  if (!exportAudited) return adminJson({ error: 'audit_failed' }, 500);

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const exportedAt = new Date().toISOString();
  const exportMetaHeaders = {
    'x-export-count': String(rows.length),
    'x-export-truncated': truncated ? '1' : '0',
    'x-export-limit': String(EXPORT_MAX),
  };
  if (format === 'json') {
    const body = JSON.stringify({
      exportedAt,
      count: rows.length,
      truncated,
      limit: EXPORT_MAX,
      filters: filterDesc || null,
      items: rows,
    }, null, 2);
    return new Response(body, {
      status: 200,
      headers: {
        ...ADMIN_HEADERS,
        ...exportMetaHeaders,
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="shuxin-letters-' + stamp + '.json"',
      },
    });
  }
  const cols = ['id', 'createdAt', 'expiresAt', 'status', 'encrypted', 'theme', 'to', 'from', 'snippet',
    'viewCount', 'maxViews', 'risk', 'adminNote', 'flaggedAt', 'reviewedAt', 'lastAccessAt', 'updatedAt', 'revoked'];
  // CSV 文件内写入导出时间、筛选条件、是否截断与实际条数，单独打开文件也能知道是否只有前 1000 条
  const csvFilter = String(filterDesc || '无').replace(/[\r\n]+/g, ' ').slice(0, 500);
  const lines = [
    '# 见信如树导出',
    '# 导出时间：' + exportedAt,
    '# 筛选条件：' + csvFilter,
    '# 是否截断：' + (truncated ? '是（已达上限 ' + EXPORT_MAX + ' 条，仅导出前 ' + rows.length + ' 条）' : '否'),
    '# 实际条数：' + rows.length,
    cols.join(','),
  ];
  for (const row of rows) lines.push(cols.map(c => csvCell(row[c])).join(','));
  return new Response('\ufeff' + lines.join('\r\n') + '\r\n', {
    status: 200,
    headers: {
      ...ADMIN_HEADERS,
      ...exportMetaHeaders,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="shuxin-letters-' + stamp + '.csv"',
    },
  });
}

async function adminGetLetter(id, env, actor = 'admin', readonly = false) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = (await getAdminMeta(env, id, got.metadata)) || defaultAdminMeta(id, got.metadata, null);
  if (got.metadata.r) rec.revoked = true;
  const kvViews = Number(await env.LETTERS.get('views:' + id)) || 0;
  const views = await currentViews(env, id, kvViews,
    got.metadata.e ? Number(got.metadata.e) + KEEP_AFTER_EXPIRY : 0);
  const row = publicRow(rec, views);

  if (!readonly) await audit(env, { actor,  letterId: id, action: 'letter_viewed', result: 'ok' });

  const detail = {
    ...row,
    ipHash: rec.ipHash || null,
    userAgentHash: rec.userAgentHash || null,
  };

  if (rec.locked || got.metadata.x) {
    // 加密信：服务端只有密文，没有密码也没有密钥，不做任何解密尝试
    return adminJson({
      ...detail,
      encrypted: true,
      to: '',
      from: '',
      snippet: '',
      body: null,
      hasCiphertext: true,
      hasPhoto: false,
      photoUrl: null,
      message: '信件已加密，服务端无法查看正文',
    });
  }

  let body = '';
  let payload = null;
  try {
    const text = await gunzipText(got.value);
    payload = JSON.parse(text);
    if (payload && typeof payload.m === 'string') body = normalizeBody(payload.m);
  } catch { payload = null; }

  const hasPhoto = !!(payload && typeof payload.p === 'string' && payload.p);
  if (hasPhoto) { detail.theme = 'custom'; detail.customTheme = true; }
  return adminJson({
    ...detail,
    encrypted: false,
    body,
    to: payload && typeof payload.to === 'string' ? normalizeName(payload.to) : row.to,
    from: payload && typeof payload.from === 'string' ? normalizeName(payload.from) : row.from,
    hasPhoto,
    // 照片不放进详情 JSON，避免大 base64 把详情接口和页面拖重；前端按需请求独立接口
    photoUrl: hasPhoto ? '/admin/api/letters/' + id + '/photo' : null,
  });
}

/* 后台按需取照片：独立接口返回二进制，不暴露给未登录用户，也不对加密信提供解密 */
async function adminLetterPhoto(id, env) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  if (got.metadata.x) return adminJson({ error: 'encrypted' }, 404);
  let payload = null;
  try { payload = JSON.parse(await gunzipText(got.value)); } catch { /* ignore */ }
  const p = payload && typeof payload.p === 'string' ? payload.p : '';
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(p);
  if (!m) return adminJson({ error: 'no_photo' }, 404);
  let bytes;
  try { bytes = b64ToBytes(m[2]); } catch { return adminJson({ error: 'no_photo' }, 404); }
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  return new Response(bytes, {
    status: 200,
    headers: {
      ...ADMIN_HEADERS,
      'content-type': 'image/' + m[1],
      'content-disposition': 'inline; filename="photo.' + ext + '"',
    },
  });
}

async function adminFlagLetter(id, req, env, actor = 'admin') {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return adminJson({ error: 'too_large' }, 413);
  const body = parsed.body;
  const risk = body && body.risk;
  if (typeof risk !== 'string' || !RISK_LEVELS.has(risk)) return adminJson({ error: 'bad_risk' }, 400);
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = await getAdminMeta(env, id, got.metadata);
  if (!rec) return adminJson({ error: 'not_found' }, 404);
  const prev = rec.risk || 'none';
  const now = Math.floor(Date.now() / 1000);
  const next = {
    ...rec,
    id,
    revoked: rec.revoked || !!got.metadata.r,
    risk,
    flaggedAt: risk === 'none' ? null : (rec.flaggedAt || now),
    updatedAt: now,
  };
  await saveAdminMeta(env, id, next, keepFor(next));
  await audit(env, { actor, 
    letterId: id,
    action: risk === 'none' ? 'risk_changed' : 'letter_flagged',
    result: 'ok',
    detail: prev + ' -> ' + risk,
  });
  return adminJson({ ok: true, id, risk, flaggedAt: next.flaggedAt });
}

async function adminNoteLetter(id, req, env, actor = 'admin') {
  const parsed = await readBody(req, 16384);
  if (parsed.tooLarge) return adminJson({ error: 'too_large' }, 413);
  const body = parsed.body;
  const note = body && body.note;
  if (typeof note !== 'string' || note.length > MAX_NOTE) return adminJson({ error: 'bad_note' }, 400);
  const rawMode = body && body.mode;
  if (rawMode !== undefined && rawMode !== 'append' && rawMode !== 'replace') {
    return adminJson({ error: 'bad_mode' }, 400);
  }
  const mode = rawMode === 'replace' ? 'replace' : 'append';
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = await getAdminMeta(env, id, got.metadata);
  if (!rec) return adminJson({ error: 'not_found' }, 404);
  const text = note.trim();
  if (mode === 'append' && !text) return adminJson({ error: 'bad_note' }, 400);
  const prev = rec.adminNote || '';
  const merged = mode === 'replace' ? text : (prev ? prev + '\n' + text : text);
  // 与批量备注保持一致：合并后超长整条拒绝，不悄悄裁掉原备注
  if (merged.length > MAX_NOTE) return adminJson({ error: 'note_too_long' }, 400);
  const now = Math.floor(Date.now() / 1000);
  const next = {
    ...rec,
    id,
    revoked: rec.revoked || !!got.metadata.r,
    adminNote: merged,
    updatedAt: now,
  };
  await saveAdminMeta(env, id, next, keepFor(next));
  await audit(env, { actor, 
    letterId: id,
    action: 'note_added',
    result: 'ok',
    detail: (mode === 'replace' ? 'replace ' : '') + text.slice(0, 120),
  });
  return adminJson({ ok: true, id, adminNote: merged, mode });
}

async function adminReviewLetter(id, req, env, actor = 'admin') {
  const parsed = await readBody(req, 4096);
  if (parsed.tooLarge) return adminJson({ error: 'too_large' }, 413);
  const body = parsed.body;
  const reviewed = !body || body.reviewed !== false;
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = await getAdminMeta(env, id, got.metadata);
  if (!rec) return adminJson({ error: 'not_found' }, 404);
  const now = Math.floor(Date.now() / 1000);
  const next = {
    ...rec,
    id,
    revoked: rec.revoked || !!got.metadata.r,
    reviewedAt: reviewed ? now : null,
    updatedAt: now,
  };
  await saveAdminMeta(env, id, next, keepFor(next));
  await audit(env, { actor,  letterId: id, action: 'letter_reviewed', result: 'ok', detail: reviewed ? 'reviewed' : 'unreviewed' });
  return adminJson({ ok: true, id, reviewedAt: next.reviewedAt });
}

async function adminRevokeLetter(id, env, actor = 'admin') {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) {
    await audit(env, { actor,  letterId: id, action: 'letter_revoked_by_admin', result: 'not_found' });
    return adminJson({ error: 'not_found' }, 404);
  }
  const now = Math.floor(Date.now() / 1000);
  const keepExp = (got.metadata.e || now) + KEEP_AFTER_EXPIRY;
  if (!got.metadata.r) {
    await env.LETTERS.put('letter:' + id, got.value, {
      metadata: { ...got.metadata, r: 1 },
      expiration: keepExp,
    });
  }
  try { await env.LETTERS.delete('meta:' + id); } catch { /* ignore */ }
  const rec = await getAdminMeta(env, id, got.metadata);
  if (rec) {
    const next = { ...rec, id, revoked: true, updatedAt: now };
    await saveAdminMeta(env, id, next, { expiration: keepExp });
  }
  await audit(env, { actor, 
    letterId: id,
    action: 'letter_revoked_by_admin',
    result: 'ok',
    detail: got.metadata.x ? 'encrypted' : 'plain',
  });
  return adminJson({ ok: true, id });
}

/* 物理清理：连同后台记录、打开次数、列表索引一起删掉，只留审计日志。
   审计写失败时不执行删除，返回 audit_failed，避免"删了却没留下记录"。 */
async function deleteIndexKeysById(env, id) {
  const failed = [];
  let cursorIn;
  for (let pages = 0; pages < 50; pages++) {
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', cursor: cursorIn });
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      if (k.name.endsWith(':' + id)) {
        try { await env.LETTERS.delete(k.name); } catch { failed.push(k.name); }
      }
    }
    if (!res || res.list_complete || !res.cursor) break;
    cursorIn = res.cursor;
  }
  return failed;
}

async function removePendingPurge(env, id) {
  try { await env.LETTERS.delete('admin:purgeq:' + id); } catch { /* ignore */ }
}

async function purgeLetterRecord(env, id, detail, actor = 'admin') {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const recRaw = await env.LETTERS.get('admin:meta:' + id);
  if (!got.value && !recRaw) return 'not_found';
  let recMeta = null;
  if (recRaw) { try { recMeta = JSON.parse(recRaw); } catch { /* ignore */ } }
  let createdAt = got.metadata && got.metadata.c;
  if (!createdAt && recMeta) createdAt = Number(recMeta.createdAt) || 0;

  // 先写一条 pending 审计占位：审计完全不可用时仍按原约定中止清理、不删除数据
  const auditKey = await auditWrite(env, { letterId: id, action: 'letter_purged', result: 'pending', detail, actor });
  if (!auditKey) return 'audit_failed';

  const keys = ['letter:' + id, 'meta:' + id, 'views:' + id, 'admin:meta:' + id];
  if (createdAt) keys.push(indexKey(createdAt, id));
  const failed = [];
  const results = await Promise.allSettled(keys.map(k => env.LETTERS.delete(k)));
  results.forEach((r, i) => { if (r.status === 'rejected') failed.push(keys[i]); });
  // 旧信两处都缺 createdAt 时算不出索引 key，按前缀扫描并匹配末尾 ID 兜底
  if (!createdAt) {
    try {
      const scanFailed = await deleteIndexKeysById(env, id);
      failed.push(...scanFailed);
    } catch { failed.push('index-scan'); }
  }
  // DO 计数状态一并清理；失败也记入待清理队列
  let doPending = false;
  if (countersAvailable(env)) {
    try { await counterCall(env, 'view:' + id, '/purge', {}); }
    catch { doPending = true; }
  }

  // 兼容旧版本留下的全局最近访问键：被清理的恰好是最近打开的信时一并清掉（新版本只写每封索引的 a 字段）
  try {
    const last = Number(await env.LETTERS.get('admin:lastAccess')) || 0;
    const lastId = await env.LETTERS.get('admin:lastAccessId') || '';
    const recLast = recMeta && Number(recMeta.lastAccessAt) || 0;
    if ((lastId && lastId === id) || (last && recLast && last === recLast)) {
      await env.LETTERS.delete('admin:lastAccess');
      await env.LETTERS.delete('admin:lastAccessId');
    }
  } catch { /* ignore */ }

  const partial = failed.length > 0 || doPending;
  if (partial) {
    // 删除失败不吞错：返回 partial，并把未删掉的键放进待清理队列，下次统计/清理时重试
    const queue = {
      id,
      keys: [...new Set(failed.filter(k => k !== 'index-scan'))],
      scan: failed.includes('index-scan') || !createdAt,
      do: doPending,
      at: Math.floor(Date.now() / 1000),
    };
    try { await env.LETTERS.put('admin:purgeq:' + id, JSON.stringify(queue), { expirationTtl: 30 * 86400 }); } catch { /* ignore */ }
    await auditWrite(env, {
      letterId: id,
      action: 'letter_purged',
      result: 'partial',
      detail: (detail + ' pending=' + failed.length + (doPending ? ' do=1' : '')).slice(0, AUDIT_DETAIL_MAX),
      actor,
    }, auditKey);
    return 'partial';
  }

  await removePendingPurge(env, id);
  await auditWrite(env, { letterId: id, action: 'letter_purged', result: 'ok', detail, actor }, auditKey);
  return 'ok';
}

/* 重试待清理队列：KV 瞬时失败或 DO 清理失败留下的尾巴，在后台访问时顺手补齐 */
async function retryPendingPurges(env, limit = 5) {
  let retried = 0;
  let pending = 0;
  try {
    const res = await env.LETTERS.list({ prefix: 'admin:purgeq:', limit: 100 });
    const keys = (res && res.keys) || [];
    pending = keys.length;
    for (const k of keys.slice(0, limit)) {
      let q = null;
      try { q = JSON.parse(await env.LETTERS.get(k.name)); } catch { /* ignore */ }
      if (!q || !q.id) { try { await env.LETTERS.delete(k.name); } catch { /* ignore */ } continue; }
      const failed = [];
      for (const key of (Array.isArray(q.keys) ? q.keys : [])) {
        try { await env.LETTERS.delete(key); } catch { failed.push(key); }
      }
      let scanFailed = null;
      if (q.scan) {
        try { scanFailed = await deleteIndexKeysById(env, q.id); } catch { scanFailed = ['index-scan']; }
      }
      let doFailed = false;
      if (q.do && countersAvailable(env)) {
        try { await counterCall(env, 'view:' + q.id, '/purge', {}); } catch { doFailed = true; }
      }
      const allFailed = [...failed, ...(scanFailed || [])];
      if (allFailed.length || doFailed) {
        q.keys = [...new Set(allFailed.filter(x => x !== 'index-scan'))];
        q.scan = q.scan && !!(scanFailed && scanFailed.length);
        q.do = doFailed;
        q.tries = (Number(q.tries) || 0) + 1;
        try { await env.LETTERS.put(k.name, JSON.stringify(q), { expirationTtl: 30 * 86400 }); } catch { /* ignore */ }
      } else {
        try { await env.LETTERS.delete(k.name); pending = Math.max(0, pending - 1); } catch { /* ignore */ }
        await audit(env, { letterId: q.id, action: 'letter_purged', result: 'ok', detail: 'retried' });
      }
      retried++;
    }
  } catch { /* ignore */ }
  return { retried, pending };
}

async function adminPurgeLetter(id, env, actor = 'admin') {
  const result = await purgeLetterRecord(env, id, 'single', actor);
  if (result === 'not_found') return adminJson({ error: 'not_found' }, 404);
  if (result === 'audit_failed') return adminJson({ error: 'audit_failed' }, 500);
  if (result === 'partial') return adminJson({ ok: false, partial: true, error: 'partial', id, pending: true }, 207);
  return adminJson({ ok: true, id });
}

/* 批量操作：逐条执行、逐条写审计，最后再补一条 batch_completed 汇总。
   单次最多 100 封，任何一条失败都不影响其他条，结果逐项返回。 */
const BATCH_ACTIONS = new Set(['flag', 'note', 'review', 'revoke', 'purge']);

async function adminBatch(req, env, nonce, actor = 'admin') {
  const parsed = await readBody(req, 65536);
  if (parsed.tooLarge) return adminJson({ error: 'too_large' }, 413);
  const body = parsed.body;
  const reject = async (error, detail) => {
    await audit(env, { actor, 
      action: 'batch_completed',
      result: 'rejected',
      detail: ('rejected=' + error + ' ' + String(detail || '')).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error }, 400);
  };
  if (!body || typeof body !== 'object') return reject('bad_request', 'body');
  const action = body.action;
  const rawAction = typeof action === 'string' ? action.slice(0, 24) : '';
  if (typeof action !== 'string' || !BATCH_ACTIONS.has(action)) return reject('bad_action', 'action=' + rawAction);
  if (!Array.isArray(body.ids)) return reject('bad_ids', 'action=' + action);
  const ids = [...new Set(body.ids.map(x => (typeof x === 'string' ? x.trim() : '')))].filter(Boolean);
  if (!ids.length || ids.length > MAX_BATCH) return reject('bad_ids', 'action=' + action + ' count=' + ids.length);
  if (ids.some(id => !/^[a-z0-9]{6,16}$/.test(id))) return reject('bad_ids', 'action=' + action + ' invalid_id');

  let risk = null;
  let note = '';
  let reviewed = true;
  if (action === 'flag') {
    risk = body.risk;
    if (typeof risk !== 'string' || !RISK_LEVELS.has(risk)) return reject('bad_risk', 'action=flag');
  } else if (action === 'note') {
    if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > MAX_NOTE) {
      return reject('bad_note', 'action=note');
    }
    note = body.note.trim();
  } else if (action === 'review') {
    reviewed = body.reviewed !== false;
  }

  // 同一会话批量操作短冷却，避免重复提交或误触造成的连点
  const wait = await adminCooldown(
    env, 'batch', nonce || 'anon',
    adminCooldownSec(env, 'ADMIN_BATCH_COOLDOWN', ADMIN_BATCH_COOLDOWN)
  );
  if (wait > 0) {
    await audit(env, { actor, 
      action: 'batch_completed',
      result: 'rate_limited',
      detail: ('action=' + action + ' ids=' + ids.length + ' retry_after=' + wait).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error: 'rate_limited', retryAfter: wait }, 429, { 'retry-after': String(wait) });
  }

  const batchId = randomHex(4);
  const now = Math.floor(Date.now() / 1000);
  const results = [];

  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    const tag = 'batch=' + batchId + ' ' + (index + 1) + '/' + ids.length;
    try {
      if (action === 'purge') {
        const done = await purgeLetterRecord(env, id, tag, actor);
        results.push(done === 'ok' ? { id, ok: true } : { id, ok: false, error: done, partial: done === 'partial' });
        continue;
      }
      const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
      if (!got.value || !got.metadata) {
        if (action === 'revoke') {
          await audit(env, { actor,  letterId: id, action: 'letter_revoked_by_admin', result: 'not_found', detail: tag });
        }
        results.push({ id, ok: false, error: 'not_found' });
        continue;
      }
      const rec = await getAdminMeta(env, id, got.metadata);
      if (!rec) {
        results.push({ id, ok: false, error: 'not_found' });
        continue;
      }
      if (action === 'flag') {
        const prev = rec.risk || 'none';
        const next = {
          ...rec, id,
          revoked: rec.revoked || !!got.metadata.r,
          risk,
          flaggedAt: risk === 'none' ? null : (rec.flaggedAt || now),
          updatedAt: now,
        };
        await saveAdminMeta(env, id, next, keepFor(next));
        const logged = await audit(env, { actor, 
          letterId: id,
          action: risk === 'none' ? 'risk_changed' : 'letter_flagged',
          result: 'ok',
          detail: tag + ' ' + prev + '->' + risk,
        });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      } else if (action === 'note') {
        const prev = rec.adminNote || '';
        const merged = prev ? prev + '\n' + note : note;
        // 合并后超长时整条拒绝，宁可这次不加，也不悄悄裁掉旧备注
        if (merged.length > MAX_NOTE) {
          await audit(env, { actor,  letterId: id, action: 'note_added', result: 'note_too_long', detail: tag + ' rejected' });
          results.push({ id, ok: false, error: 'note_too_long' });
          continue;
        }
        const next = {
          ...rec, id,
          revoked: rec.revoked || !!got.metadata.r,
          adminNote: merged,
          updatedAt: now,
        };
        await saveAdminMeta(env, id, next, keepFor(next));
        const logged = await audit(env, { actor,  letterId: id, action: 'note_added', result: 'ok', detail: tag + ' ' + note.slice(0, 96) });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      } else if (action === 'review') {
        const next = {
          ...rec, id,
          revoked: rec.revoked || !!got.metadata.r,
          reviewedAt: reviewed ? now : null,
          updatedAt: now,
        };
        await saveAdminMeta(env, id, next, keepFor(next));
        const logged = await audit(env, { actor, 
          letterId: id,
          action: 'letter_reviewed',
          result: 'ok',
          detail: tag + ' ' + (reviewed ? 'reviewed' : 'unreviewed'),
        });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      } else {
        const keepExp = (got.metadata.e || now) + KEEP_AFTER_EXPIRY;
        if (!got.metadata.r) {
          await env.LETTERS.put('letter:' + id, got.value, {
            metadata: { ...got.metadata, r: 1 },
            expiration: keepExp,
          });
        }
        try { await env.LETTERS.delete('meta:' + id); } catch { /* ignore */ }
        const next = { ...rec, id, revoked: true, updatedAt: now };
        await saveAdminMeta(env, id, next, { expiration: keepExp });
        const logged = await audit(env, { actor, 
          letterId: id,
          action: 'letter_revoked_by_admin',
          result: 'ok',
          detail: tag + ' ' + (got.metadata.x ? 'encrypted' : 'plain'),
        });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      }
      results.push({ id, ok: true });
    } catch {
      results.push({ id, ok: false, error: 'internal' });
    }
  }

  const okCount = results.filter(r => r.ok).length;
  const failCount = results.length - okCount;
  await audit(env, { actor, 
    action: 'batch_completed',
    result: failCount ? 'partial' : 'ok',
    detail: action + ' ok=' + okCount + ' fail=' + failCount + ' total=' + results.length + ' batch=' + batchId,
  });
  return adminJson({ ok: true, action, batchId, okCount, failCount, results });
}

async function adminAuditList(env, url) {
  const sp = url.searchParams;
  const limitRaw = Number(sp.get('limit'));
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50));
  const letterId = (sp.get('letterId') || '').trim().slice(0, 32);
  const action = (sp.get('action') || '').trim().slice(0, 40);
  let cursorIn = sp.get('cursor') || undefined;
  let nextCursor = null;
  const rows = [];
  let pages = 0;

  while (rows.length < limit && pages < 10) {
    const pageSize = Math.max(1, limit - rows.length);
    const res = await env.LETTERS.list({ prefix: 'audit:', limit: pageSize, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    if (!keys.length) break;
    for (const k of keys) {
      if (rows.length >= limit) break;
      const m = k.metadata || {};
      if (letterId && m.l !== letterId) continue;
      if (action && m.a !== action) continue;
      // 新格式 metadata 已带全部展示字段，不用再读一遍 value
      if (m.i && m.a && m.t) {
        rows.push({
          id: m.i,
          letterId: m.l || '',
          action: m.a,
          result: m.r || 'ok',
          admin: 'admin',
          time: m.t,
          timeIso: new Date(Number(m.t) * 1000).toISOString(),
          detail: m.d || '',
        });
        continue;
      }
      const raw = await env.LETTERS.get(k.name);
      if (!raw) continue;
      try { rows.push(JSON.parse(raw)); } catch { /* ignore */ }
    }
    if (res.list_complete) { nextCursor = null; break; }
    nextCursor = res.cursor || null;
    if (rows.length >= limit) break;
    cursorIn = res.cursor;
    if (!cursorIn) break;
  }
  return adminJson({ items: rows, nextCursor, scannedPages: pages });
}

const HEALTH_SNAPSHOT_KEY = 'admin:health:snapshot';
const HEALTH_SNAPSHOT_TTL = 7 * 86400;
const ERROR_SPIKE_TOTAL = 25;
const ERROR_SPIKE_SINGLE = 10;
const CLIENT_SPIKE_TOTAL = 50;
const CLIENT_SPIKE_SINGLE = 20;
const INDEX_SCALE_WARN = 40000; // 索引信封数接近 50 页扫描上限（约 5 万）时提示迁移 D1 / DO 有序索引

function metricTotals(counts) {
  let total = 0, max = 0;
  const rows = counts && typeof counts === 'object' ? counts : {};
  for (const k of Object.keys(rows)) {
    const n = Number(rows[k]) || 0;
    total += n;
    if (n > max) max = n;
  }
  return { total, max };
}

/* 后台运行健康：把 DO 降级、Turnstile 未启用、metadata 预算、索引扫描截断、
   清理队列积压、接口/客户端错误突增汇总成一组问题列表，供后台直接查看与外部探测。 */
function buildAdminHealth(input) {
  const nowSec = Math.floor(Date.now() / 1000);
  const day = new Date(nowSec * 1000).toISOString().slice(0, 10);
  const issues = [];
  const add = (level, code, message) => issues.push({ level, code, message });
  const kvOk = input.kvOk !== false;
  if (!kvOk) add('error', 'kv_unavailable', 'KV 读取失败，信件读写与后台功能可能不可用。');
  const countersBound = !!input.countersBound;
  const countersReachable = input.countersReachable !== false;
  if (!countersBound) add('warn', 'counters_unbound', '未绑定 Durable Object 计数器，打开次数与创建限流为近似值。');
  else if (!countersReachable) add('warn', 'counters_degraded', 'Durable Object 计数器不可达，已回退 KV 近似计数。');
  const ts = input.turnstile || { enabled: false, siteKey: false, secret: false, partial: false };
  if (!ts.enabled) {
    if (ts.partial) add('warn', 'turnstile_partial', 'Turnstile 只配置了 siteKey / secret 其中一项，当前未启用，人机验证已跳过。');
    else add('warn', 'turnstile_disabled', '当前未启用 Turnstile，创建信件不做人机验证。');
  }
  const idx = input.index || {};
  if (idx.available !== false) {
    const metaBytes = Number(idx.metaMaxBytes) || 0;
    const budget = Number(idx.metaBudget) || KV_META_LIMIT;
    if (metaBytes > budget) {
      add('error', 'index_meta_over_budget', '索引 metadata 最大 ' + metaBytes + '/' + budget + ' 字节（记录 ' + (idx.metaMaxId || '未知') + '），超过 KV 上限，写入会按策略截断或拒绝。');
    } else if (metaBytes > Math.floor(budget * 0.8)) {
      add('warn', 'index_meta_near_budget', '索引 metadata 最大 ' + metaBytes + '/' + budget + ' 字节（记录 ' + (idx.metaMaxId || '未知') + '），接近 KV 上限，超限会先截断摘要、再清空姓名。');
    }
    if (idx.truncated) add('warn', 'index_scan_truncated', '统计只扫描了前 ' + (Number(idx.scannedPages) || 50) + ' 页索引（约 5 万条），总数与分类计数可能偏少。');
    const letterCount = Number(idx.letterCount) || 0;
    if (letterCount >= INDEX_SCALE_WARN) {
      add('warn', 'index_scale_near_limit', '索引已扫描约 ' + letterCount + ' 封，达到扩容提示阈值 ' + INDEX_SCALE_WARN + '；列表/统计仍依赖 KV 前缀扫描，建议规划迁移到 D1 或 Durable Object 有序索引。');
    }
  }
  const purgePending = Number(input.pendingPurges) || 0;
  if (purgePending > 20) add('error', 'purge_backlog', '待重试清理队列积压 ' + purgePending + ' 项。');
  else if (purgePending > 0) add('warn', 'purge_backlog', '待重试清理队列有 ' + purgePending + ' 项，下次总览或清理时会继续重试。');
  const errs = metricTotals(input.errors);
  if (errs.total >= ERROR_SPIKE_TOTAL || errs.max >= ERROR_SPIKE_SINGLE) {
    add('error', 'error_spike', '今日接口异常计数突增：共 ' + errs.total + ' 次，单项最高 ' + errs.max + ' 次。');
  }
  const clients = metricTotals(input.clientErrors);
  if (clients.total >= CLIENT_SPIKE_TOTAL || clients.max >= CLIENT_SPIKE_SINGLE) {
    add('warn', 'client_error_spike', '今日客户端上报错误偏多：共 ' + clients.total + ' 次，单项最高 ' + clients.max + ' 次。');
  }
  let status = 'ok';
  if (!kvOk) status = 'down';
  else if (issues.some(i => i.level === 'error') || issues.some(i => i.level === 'warn')) status = 'degraded';
  return {
    status,
    checkedAt: nowSec,
    version: APP_VERSION,
    kvOk,
    counters: {
      bound: countersBound,
      reachable: countersBound ? countersReachable : false,
      viewsApproximate: !(countersBound && countersReachable),
    },
    turnstile: ts,
    index: idx.available === false ? { available: false } : {
      available: true,
      metaMaxBytes: Number(idx.metaMaxBytes) || 0,
      metaMaxId: idx.metaMaxId || null,
      metaBudget: Number(idx.metaBudget) || KV_META_LIMIT,
      truncated: !!idx.truncated,
      scannedPages: Number(idx.scannedPages) || 0,
      letterCount: Number(idx.letterCount) || 0,
      scaleWarnAt: INDEX_SCALE_WARN,
      snapshotAt: Number(idx.snapshotAt) || null,
    },
    purge: { pending: purgePending, retried: Number(input.purgeRetried) || 0 },
    errors: {
      date: input.errorsDate || day,
      counts: input.errors && typeof input.errors === 'object' ? input.errors : {},
      total: errs.total,
      max: errs.max,
      spike: errs.total >= ERROR_SPIKE_TOTAL || errs.max >= ERROR_SPIKE_SINGLE,
    },
    clientErrors: {
      date: input.clientDate || input.errorsDate || day,
      counts: input.clientErrors && typeof input.clientErrors === 'object' ? input.clientErrors : {},
      total: clients.total,
      max: clients.max,
      spike: clients.total >= CLIENT_SPIKE_TOTAL || clients.max >= CLIENT_SPIKE_SINGLE,
    },
    issues,
  };
}

async function probeCounters(env) {
  if (!countersAvailable(env)) return { bound: false, reachable: false };
  let timer = 0;
  try {
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 1500); });
    try {
      const r = await Promise.race([counterCall(env, 'health:probe', '/ping', {}), timeout]);
      return { bound: true, reachable: !!(r && r.ok) };
    } finally { clearTimeout(timer); }
  } catch { return { bound: true, reachable: false }; }
}

/* 轻量健康接口（后台登录后可见）：实时探测 KV/DO，结合最近一次总览快照，
   不必每次重新扫描全部索引即可判断降级情况。 */
async function adminHealth(env) {
  let kvOk = true;
  try { await env.LETTERS.get('health:probe'); } catch { kvOk = false; }
  const pc = await probeCounters(env);
  const ts = turnstileStatus(env);
  const day = new Date().toISOString().slice(0, 10);
  let errors = {}, clientErrors = {};
  try { errors = await readMetricPrefix(env, 'metric:err:' + day + ':'); } catch { /* ignore */ }
  try { clientErrors = await readMetricPrefix(env, 'metric:client:' + day + ':'); } catch { /* ignore */ }
  let pendingPurges = 0;
  try {
    const r = await env.LETTERS.list({ prefix: 'admin:purgeq:', limit: 100 });
    pendingPurges = ((r && r.keys) || []).length;
  } catch { /* ignore */ }
  let snap = null;
  try {
    const raw = await env.LETTERS.get(HEALTH_SNAPSHOT_KEY);
    if (raw) snap = JSON.parse(raw);
  } catch { /* ignore */ }
  const health = buildAdminHealth({
    kvOk,
    countersBound: pc.bound,
    countersReachable: pc.reachable,
    turnstile: ts,
    index: snap ? {
      available: true,
      metaMaxBytes: snap.indexMetaMaxBytes,
      metaMaxId: snap.indexMetaMaxId,
      metaBudget: KV_META_LIMIT,
      truncated: !!snap.truncated,
      scannedPages: snap.scannedPages,
      letterCount: Number(snap.total) || 0,
      snapshotAt: snap.at,
    } : { available: false },
    pendingPurges,
    errors,
    clientErrors,
    errorsDate: day,
    clientDate: day,
  });
  return adminJson(health);
}

async function adminStats(env, ctx, readonly = false) {
  // 预览只读环境不跑补索引/清理重试（GET 不能产生副作用）；正常后台保持原行为
  const indexing = readonly ? await backfillStatus(env) : await ensureAdminBoot(env, ctx);
  let purgeQueue = { retried: 0, pending: 0 };
  if (readonly) {
    // 预览只读环境只统计积压条数，不触发重试/删除等副作用
    try {
      const q = await env.LETTERS.list({ prefix: 'admin:purgeq:', limit: 100 });
      purgeQueue = { retried: 0, pending: ((q && q.keys) || []).length };
    } catch { /* ignore */ }
  } else {
    try { purgeQueue = await retryPendingPurges(env, 5); } catch { /* ignore */ }
  }
  let cursorIn;
  let pages = 0;
  let total = 0, plain = 0, encrypted = 0, revoked = 0, expired = 0, highRisk = 0, latestCreated = 0;
  let reviewed = 0, unreviewed = 0, encryptedUnreviewed = 0, purgeable = 0;
  let latestAccessed = 0, maxIndexMetaBytes = 0, indexMetaMaxId = null;
  let complete = false;
  const nowSec = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  while (pages < 50) {
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', limit: 1000, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      const m = k.metadata || {};
      total++;
      if (m.x) encrypted++; else plain++;
      if (m.r) revoked++;
      else if (m.e && nowSec > Number(m.e)) expired++;
      // 过期已超过 30 天保留窗口却仍留在索引里的“过期残片”，正常会被 KV TTL 清掉
      if (m.e && Number(m.e) + KEEP_AFTER_EXPIRY < nowSec) purgeable++;
      if (m.risk === 'high') highRisk++;
      if (Number(m.rv) > 0) reviewed++;
      else {
        unreviewed++;
        if (m.x) encryptedUnreviewed++;
      }
      if (Number(m.c) > latestCreated) latestCreated = Number(m.c);
      // 最近访问不再写全局单键（并发会互相覆盖）：直接取索引 metadata 里的每封 lastAccessAt 最大值
      if (Number(m.a) > latestAccessed) latestAccessed = Number(m.a);
      // 监控索引 metadata 体积（KV 限制 1024 字节），字段继续增多时提前在后台提示
      try {
        const bytes = enc.encode(JSON.stringify(m)).length;
        if (bytes > maxIndexMetaBytes) {
          maxIndexMetaBytes = bytes;
          indexMetaMaxId = typeof m.i === 'string' ? m.i : null;
        }
      } catch { /* ignore */ }
    }
    if (!res || res.list_complete || !res.cursor) { complete = true; break; }
    cursorIn = res.cursor;
    if (!cursorIn) { complete = true; break; }
  }
  // 50 页（约 5 万条）还没扫完时总数/分类计数偏少，明确标 truncated，后台页面提示
  const truncated = !complete;

  // 当日接口异常 / 客户端上报分类计数（近似，只用于诊断）
  const errorsDate = new Date().toISOString().slice(0, 10);
  const errors = await readMetricPrefix(env, 'metric:err:' + errorsDate + ':');
  const clientErrors = await readMetricPrefix(env, 'metric:client:' + errorsDate + ':');
  const countersBound = countersAvailable(env);
  const countersReachable = countersBound ? (await probeCounters(env)).reachable : false;
  const health = buildAdminHealth({
    kvOk: true,
    countersBound,
    countersReachable,
    turnstile: turnstileStatus(env),
    index: {
      available: true,
      metaMaxBytes: maxIndexMetaBytes,
      metaMaxId: indexMetaMaxId,
      metaBudget: KV_META_LIMIT,
      truncated,
      scannedPages: pages,
      letterCount: total,
      snapshotAt: nowSec,
    },
    pendingPurges: purgeQueue.pending,
    purgeRetried: purgeQueue.retried,
    errors,
    clientErrors,
    errorsDate,
    clientDate: errorsDate,
  });
  // 保存轻量快照给 /admin/api/health 使用，避免每次健康探测都重扫 50 页索引；预览只读不写
  if (!readonly) {
    try {
      await env.LETTERS.put(HEALTH_SNAPSHOT_KEY, JSON.stringify({
        at: nowSec,
        indexMetaMaxBytes: maxIndexMetaBytes,
        indexMetaMaxId,
        truncated,
        scannedPages: pages,
        pendingPurges: purgeQueue.pending,
        total,
      }), { expirationTtl: HEALTH_SNAPSHOT_TTL });
    } catch { /* ignore */ }
  }

  return adminJson({
    total,
    plain,
    encrypted,
    revoked,
    expired,
    highRisk,
    reviewed,
    unreviewed,
    encryptedUnreviewed,
    latestCreated: latestCreated || null,
    latestAccessed: latestAccessed || null,
    purgeable,
    truncated,
    scannedPages: pages,
    indexMetaMaxBytes: maxIndexMetaBytes,
    indexMetaMaxId,
    indexMetaBudget: KV_META_LIMIT,
    pendingPurges: purgeQueue.pending,
    purgeRetried: purgeQueue.retried,
    backfill: await backfillStatus(env),
    errors,
    errorsDate,
    clientErrors,
    clientErrorsDate: errorsDate,
    health,
    turnstile: health.turnstile,
    viewsApproximate: !(countersBound && countersReachable),
    counters: countersBound,
    indexing,
  });
}

function adminOriginAllowed(req, url) {
  // 后台写接口只接受同源浏览器请求：Origin 存在时必须与当前站点一致；Sec-Fetch-Site 明确跨站则拒绝
  const origin = req.headers.get('origin');
  if (origin && origin !== url.origin) return false;
  const site = (req.headers.get('sec-fetch-site') || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

/* 监控只读令牌：给定时监控用的最小权限凭证，只允许 GET /admin/api/health，
   不再让每分钟巡检脚本保管、反复提交真管理员密码；未配置或过短（<16）时不启用。 */
async function monitorTokenAllowed(req, env) {
  const expected = env && typeof env.MONITOR_TOKEN === 'string' ? env.MONITOR_TOKEN.trim() : '';
  if (expected.length < 16) return false;
  const auth = req.headers.get('authorization') || '';
  const token = auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : String(req.headers.get('x-monitor-token') || '').trim();
  if (!token) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(token)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const ua = new Uint8Array(a), ub = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

async function handleAdminApi(req, env, url, ctx) {
  const p = url.pathname;
  let m;

  if (req.method !== 'GET' && req.method !== 'HEAD' && !adminOriginAllowed(req, url)) {
    bumpErrorMetric(env, ctx, 'admin.bad_origin');
    return adminJson({ error: 'bad_origin' }, 403);
  }
  const previewReadonly = isPreviewHost(url, env);

  if (p === '/admin/api/login' && req.method === 'POST') return adminLogin(req, env, ctx);
  // 只读监控令牌只能访问健康快照，不能读写后台其他接口
  if (p === '/admin/api/health' && (req.method === 'GET' || req.method === 'HEAD') && await monitorTokenAllowed(req, env)) {
    return adminHealth(env);
  }

  const admin = await adminSession(req, env);
  if (!admin) {
    bumpErrorMetric(env, ctx, 'admin.unauthorized');
    return adminJson({ error: 'unauthorized' }, 401);
  }
  const actor = admin.user || 'admin';
  const forbidden = () => adminJson({ error: 'forbidden', role: admin.role }, 403);

  if (p === '/admin/api/session' && req.method === 'GET') {
    const nowSec = Math.floor(Date.now() / 1000);
    const obj = decodeSessionPayload(getCookie(req, ADMIN_COOKIE));
    const expiresAt = obj && typeof obj.e === 'number' && obj.e > 0 ? obj.e : nowSec + ADMIN_SESSION_TTL;
    return adminJson({
      ok: true,
      user: admin.user,
      role: admin.role,
      roleName: ADMIN_ROLE_NAMES[admin.role] || admin.role,
      sessionTtl: ADMIN_SESSION_TTL,
      expiresAt,
      remainingSec: Math.max(0, expiresAt - nowSec),
    });
  }
  if (p === '/admin/api/logout' && req.method === 'POST') {
    try { await revokeSession(env, getCookie(req, ADMIN_COOKIE)); } catch { /* ignore */ }
    await audit(env, { action: 'admin_logout', result: 'ok', actor });
    return adminJson({ ok: true }, 200, { 'set-cookie': adminCookie('', 0, req) });
  }
  if (p === '/admin/api/stats' && req.method === 'GET') return adminStats(env, ctx, previewReadonly);
  if (p === '/admin/api/health' && req.method === 'GET') return adminHealth(env);
  if (p === '/admin/api/letters' && req.method === 'GET') return adminListLetters(env, url, ctx, previewReadonly);
  if (p === '/admin/api/roam/letters' && req.method === 'GET') {
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    return adminRoamLetters(env, url);
  }
  m = p.match(/^\/admin\/api\/roam\/letters\/([a-z0-9]{6,16})\/?$/);
  if (m) {
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    if (req.method !== 'DELETE' && req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminDeleteRoamLetter(m[1], env, actor, ctx);
  }
  if (p === '/admin/api/audit' && req.method === 'GET') return adminAuditList(env, url);
  if (p === '/admin/api/export' && req.method === 'GET') {
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    return adminExport(env, url, sessionNonce(req), actor, previewReadonly);
  }
  if (p === '/admin/api/batch' && req.method === 'POST') {
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    return adminBatch(req, env, sessionNonce(req), actor);
  }
  if (p === '/admin/api/backfill' && req.method === 'GET') {
    return adminJson(await backfillStatus(env));
  }
  if (p === '/admin/api/backfill' && req.method === 'POST') {
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    await startAdminBackfill(env, ctx);
    return adminJson({ ok: true, started: true, indexing: true });
  }
  if (p === '/admin/api/admins') {
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    if (req.method === 'GET') return adminListAdmins(env);
    if (req.method === 'POST') return adminSaveAdmin(req, env, actor);
    return adminJson({ error: 'method_not_allowed' }, 405);
  }
  m = p.match(/^\/admin\/api\/admins\/([a-z0-9][a-z0-9_.-]{1,31})\/?$/);
  if (m) {
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    if (req.method !== 'DELETE') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminDeleteAdmin(m[1], env, actor, admin.user);
  }

  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/photo\/?$/);
  if (m) {
    if (req.method !== 'GET') return adminJson({ error: 'method_not_allowed' }, 405);
    // 正文与照片只对 moderator 及以上开放；viewer 只能看列表/统计等元数据
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    return adminLetterPhoto(m[1], env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/?$/);
  if (m) {
    if (req.method !== 'GET') return adminJson({ error: 'method_not_allowed' }, 405);
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    return adminGetLetter(m[1], env, actor, previewReadonly);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/flag\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    return adminFlagLetter(m[1], req, env, actor);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/note\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    return adminNoteLetter(m[1], req, env, actor);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/review\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    if (!roleAtLeast(admin.role, 'moderator')) return forbidden();
    return adminReviewLetter(m[1], req, env, actor);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/revoke\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    return adminRevokeLetter(m[1], env, actor);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/purge\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    if (!roleAtLeast(admin.role, 'admin')) return forbidden();
    return adminPurgeLetter(m[1], env, actor);
  }

  return adminJson({ error: 'not_found' }, 404);
}

/* ---------- /roam/l/:id 单棵漫游树分享页 ----------
   社交平台抓取不执行 JS，需要服务端注入这一棵树对应的标题/摘要/canonical；
   真实浏览器打开后用 meta refresh 跳回漫游空间并定位到这棵树（无需内联脚本，符合 CSP）。 */
async function roamLetterPage(id, url, env) {
  const found = await findRoamLetter(env, id);
  const rec = found.letter;
  const notFound = async (status = 404) => {
    let body = '<!doctype html><meta charset="utf-8"><title>这条路走不通 · 见信如树</title><p>这棵树已经不在路上了。</p>';
    try {
      const nf = await env.ASSETS.fetch(new URL('/404.html', url));
      const text = await nf.text();
      if (text) body = text;
    } catch { /* ignore */ }
    return new Response(body, {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        ...(status === 503 ? { 'retry-after': '5' } : {}),
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'SAMEORIGIN',
        'permissions-policy': 'camera=(), microphone=(), geolocation=()',
        'strict-transport-security': HSTS,
        'cross-origin-opener-policy': 'same-origin',
        'content-security-policy': PUBLIC_CSP,
      },
    });
  };
  if (!rec || typeof rec.body !== 'string' || !rec.body.trim()) return notFound(found.pending ? 503 : 404);
  const pub = roamPublicFields(rec, '');
  const title = '写给' + pub.to + '的信 · ' + pub.from + ' · 见信如树';
  const desc = Array.from(pub.body.replace(/\s+/g, ' ').trim()).slice(0, 72).join('') || '路边的一棵树上挂着一封信，点开读一读。';
  const canonical = url.origin + '/roam/l/' + id;
  const go = '/roam?planted=' + id + '&from=share';
  let res;
  try { res = await env.ASSETS.fetch(new URL('/roam.html', url)); }
  catch { return notFound(); }
  let html = await res.text();
  html = html
    .replace('<head>', '<head>\n<meta http-equiv="refresh" content="0; url=' + esc(go) + '" />')
    .replace(/<title>[\s\S]*?<\/title>/, '<title>' + esc(title) + '</title>')
    .replace(/(<meta name="description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<meta property="og:title" content=")[^"]*(")/, '$1' + esc(title) + '$2')
    .replace(/(<meta property="og:description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<meta property="og:url" content=")[^"]*(")/, '$1' + esc(canonical) + '$2')
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, '$1' + esc(title) + '$2')
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<link rel="canonical" href=")[^"]*(")/, '$1' + esc(canonical) + '$2');
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': PUBLIC_CSP,
    },
  });
}

/* ---------- /s/:id 页面 ---------- */
async function letterPage(id, url, env, _req) {
  // 不要带上条件请求头，否则可能拿到 304 空正文
  const res = await env.ASSETS.fetch(new URL('/index.html', url));
  let html = await res.text();

  const meta = await metaOf(env, id);
  let title = '见信如树';
  let desc = '写一封信，把它撕开、种下，长成一棵树，再把链接寄出去。';

  // 已撤回、已过期或次数用完的信不再生成带署名/摘要的聊天预览
  const now = Math.floor(Date.now() / 1000);
  let dead = false;
  if (meta) {
    if (meta.r || (meta.e && now > meta.e)) dead = true;
    else if (meta.m) {
      const kvViews = Number(await env.LETTERS.get('views:' + id)) || 0;
      const v = await currentViews(env, id, kvViews,
        meta.e ? Number(meta.e) + KEEP_AFTER_EXPIRY : 0);
      if (v >= meta.m) dead = true;
    }
  }
  if (dead) {
    title = '这封信现在打不开了 · 见信如树';
    desc = '链接可能已经过期、被撤回，或者打开次数已经用完。';
  } else if (meta) {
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
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': PUBLIC_CSP,
    },
  });
}

/* ---------- /m/:id 管理页 ---------- */
function managePage(_id) {
  const html = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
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
    <dt>次数说明</dt><dd>以服务端原子计数为准；页面展示可能有短暂同步延迟，仅用于"只看一次"等次数限制</dd>
  </dl>
  <button id="revoke" disabled>撤回这封信</button>
  <button class="ghost" id="back">回到首页</button>
  <p class="msg" id="msg" role="status"></p>
</div>
<script src="/js/manage.js?v=90"></script>
</body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': PUBLIC_CSP,
    },
  });
}

export default {
  async scheduled(event, env, ctx) {
    // 定时补跑待清理队列：KV 瞬时失败或 DO 清理失败留下的尾巴不再只靠后台访问触发
    try { ctx.waitUntil(retryPendingPurges(env, 50)); } catch { /* ignore */ }
    // 顺带给最近漫游信补建缺失的 roamid 索引（覆盖写入失败或更早的历史记录）
    try { ctx.waitUntil(repairRecentRoamIndexes(env)); } catch { /* ignore */ }
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      return await handlePublicFetch(req, env, ctx, url);
    } catch (err) {
      try { bumpErrorMetric(env, ctx, 'public.internal'); } catch { /* ignore */ }
      try { console.error(JSON.stringify({ evt: 'public_internal', path: url.pathname, msg: String(err && err.message || err).slice(0, 160) })); } catch { /* ignore */ }
      if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
        return json({ error: 'internal' }, 500);
      }
      return new Response('服务暂时不可用，请稍后再试。', {
        status: 500,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'SAMEORIGIN',
          'strict-transport-security': HSTS,
        },
      });
    }
  },
};

async function handlePublicFetch(req, env, ctx, url) {
  {
    const p = url.pathname;
    const previewBlocked = previewReadonlyResponse(req, env, url);
    if (previewBlocked) return previewBlocked;

    /* ----- 管理员后台 ----- */
    if (p === '/admin' || p === '/admin/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return adminJson({ error: 'method_not_allowed' }, 405);
      try {
        return await deliverAdminPage(req, env);
      } catch {
        return new Response('服务暂时不可用', { status: 500, headers: { ...ADMIN_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
      }
    }
    if (p === '/admin/api' || p.startsWith('/admin/api/')) {
      try {
        return await handleAdminApi(req, env, url, ctx);
      } catch (err) {
        // 不泄露栈信息、KV key 结构或内部细节；只留一条便于检索的结构化错误日志
        bumpErrorMetric(env, ctx, 'admin.internal');
        try { console.error(JSON.stringify({ evt: 'admin_internal', path: url.pathname, msg: String(err && err.message || err).slice(0, 160) })); } catch { /* ignore */ }
        return adminJson({ error: 'internal' }, 500);
      }
    }
    if (p.startsWith('/admin/')) {
      return new Response('Not Found', { status: 404, headers: { ...ADMIN_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
    }

    {
      const lm = p.match(/^\/roam\/l\/([a-z0-9]{6,16})\/?$/);
      if (lm) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
        return roamLetterPage(lm[1], url, env);
      }
    }
    if (p === '/roam' || p === '/roam/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      const res = await env.ASSETS.fetch(new URL('/roam.html', url));
      const h = new Headers(res.headers);
      h.set('content-type', 'text/html; charset=utf-8');
      h.set('cache-control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
      h.set('content-security-policy', PUBLIC_CSP);
      h.set('referrer-policy', 'no-referrer');
      h.set('x-content-type-options', 'nosniff');
      h.set('x-frame-options', 'SAMEORIGIN');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      h.set('strict-transport-security', HSTS);
      h.set('cross-origin-opener-policy', 'same-origin');
      return new Response(res.body, { status: res.status, headers: h });
    }

    if (p === '/roam/write' || p === '/roam/write/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      const res = await env.ASSETS.fetch(new URL('/roam-write.html', url));
      const h = new Headers(res.headers);
      h.set('content-type', 'text/html; charset=utf-8');
      h.set('cache-control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
      h.set('content-security-policy', PUBLIC_CSP);
      h.set('referrer-policy', 'no-referrer');
      h.set('x-content-type-options', 'nosniff');
      h.set('x-frame-options', 'SAMEORIGIN');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      h.set('strict-transport-security', HSTS);
      h.set('cross-origin-opener-policy', 'same-origin');
      return new Response(res.body, { status: res.status, headers: h });
    }

    if (p === '/privacy' || p === '/privacy/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      const res = await env.ASSETS.fetch(new URL('/privacy.html', url));
      const h = new Headers(res.headers);
      h.set('content-type', 'text/html; charset=utf-8');
      h.set('cache-control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
      h.set('content-security-policy', PUBLIC_CSP);
      h.set('referrer-policy', 'no-referrer');
      h.set('x-content-type-options', 'nosniff');
      h.set('x-frame-options', 'SAMEORIGIN');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      h.set('strict-transport-security', HSTS);
      h.set('cross-origin-opener-policy', 'same-origin');
      return new Response(res.body, { status: res.status, headers: h });
    }

    /* ----- 公开接口 ----- */
    const allowOnly = allow => json({ error: 'method_not_allowed' }, 405, { allow });
    if (p === '/robots.txt') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return allowOnly('GET, HEAD');
      const res = await env.ASSETS.fetch(new URL('/robots.txt', url));
      const h = new Headers(res.headers);
      h.set('content-type', 'text/plain; charset=utf-8');
      h.set('cache-control', 'public, max-age=3600');
      h.set('referrer-policy', 'no-referrer');
      h.set('x-content-type-options', 'nosniff');
      h.set('x-frame-options', 'SAMEORIGIN');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      h.set('strict-transport-security', HSTS);
      h.set('cross-origin-opener-policy', 'same-origin');
      return new Response(res.body, { status: res.status, headers: h });
    }
    if (p === '/sitemap.xml') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return allowOnly('GET, HEAD');
      const res = await env.ASSETS.fetch(new URL('/sitemap.xml', url));
      const h = new Headers(res.headers);
      h.set('content-type', 'application/xml; charset=utf-8');
      h.set('cache-control', 'public, max-age=3600');
      h.set('referrer-policy', 'no-referrer');
      h.set('x-content-type-options', 'nosniff');
      h.set('x-frame-options', 'SAMEORIGIN');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      h.set('strict-transport-security', HSTS);
      h.set('cross-origin-opener-policy', 'same-origin');
      return new Response(res.body, { status: res.status, headers: h });
    }
    if (p === '/api/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return allowOnly('GET, HEAD');
      // 轻量健康检查：只探测 KV 可读，不暴露配置、版本号以外的内部细节
      let kv = false;
      try { await env.LETTERS.get('health:probe'); kv = true; } catch { kv = false; }
      return json({
        ok: kv,
        version: APP_VERSION,
        kv,
        counters: countersAvailable(env),
        time: Math.floor(Date.now() / 1000),
      }, kv ? 200 : 503, { 'cache-control': 'no-store' });
    }
    if (p === '/api/config') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return allowOnly('GET, HEAD');
      const conf = turnstileSettings(env);
      return json({
        turnstile: conf ? { siteKey: conf.siteKey } : null,
        counters: countersAvailable(env),
        version: APP_VERSION,
      });
    }
    if (p === '/api/telemetry') {
      if (req.method !== 'POST') return allowOnly('POST');
      return clientTelemetry(req, env, ctx);
    }
    if (p === '/api/roam/letters') {
      if (req.method === 'GET' || req.method === 'HEAD') return roamLettersList(env, url);
      if (req.method === 'POST') return createRoamLetter(req, env, ctx);
      return allowOnly('GET, HEAD, POST');
    }
    {
      const rm = p.match(/^\/api\/roam\/letters\/([a-z0-9]{6,16})\/(report|delete)\/?$/);
      if (rm) {
        if (req.method !== 'POST') return allowOnly('POST');
        return rm[2] === 'report'
          ? reportRoamLetter(rm[1], req, env, ctx)
          : deleteOwnRoamLetter(rm[1], req, env, ctx);
      }
    }
    {
      const vm = p.match(/^\/api\/roam\/letters\/([a-z0-9]{6,16})\/view\/?$/);
      if (vm) {
        if (req.method !== 'POST') return allowOnly('POST');
        return countRoamView(env, vm[1], req);
      }
    }
    if (p === '/api/letters') {
      if (req.method === 'POST') return createLetter(req, env, ctx);
      return allowOnly('POST');
    }

    let m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/?$/);
    if (m) {
      if (req.method !== 'GET') return allowOnly('GET');
      return readLetter(m[1], req, env, ctx);
    }

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/opened\/?$/);
    if (m) {
      if (req.method !== 'POST') return allowOnly('POST');
      return openLetter(m[1], req, env, ctx);
    }

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/revoke\/?$/);
    if (m) {
      if (req.method !== 'POST') return allowOnly('POST');
      return revokeLetter(m[1], req, env, ctx);
    }

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/manage\/?$/);
    if (m) {
      if (req.method !== 'POST') return allowOnly('POST');
      return manageLetter(m[1], req, env, ctx);
    }

    m = p.match(/^\/s\/([a-z0-9]{6,16})\/?$/);
    if (m) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      return letterPage(m[1], url, env, req);
    }

    m = p.match(/^\/m\/([a-z0-9]{6,16})\/?$/);
    if (m) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      return managePage(m[1]);
    }

    if (p.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    // 静态资源也套一层安全头；cache-control 等原有头保持不动
    let res = await env.ASSETS.fetch(req);
    // 品牌化 404：页面类请求找不到时给一页能看懂的引导（回首页/漫游），
    // 不再是空响应；带扩展名的资源请求保持原样 404，不冒充 HTML
    if (res.status === 404 && (req.method === 'GET' || req.method === 'HEAD') &&
        !/\.[a-z0-9]{2,5}$/i.test(p)) {
      try {
        const nf = await env.ASSETS.fetch(new URL('/404.html', url));
        if (nf.ok) res = new Response(nf.body, { status: 404, statusText: 'Not Found', headers: nf.headers });
      } catch { /* 兜底失败就返回原 404 */ }
    }
    const h = new Headers(res.headers);
    h.set('referrer-policy', 'no-referrer');
    h.set('x-content-type-options', 'nosniff');
    h.set('x-frame-options', 'SAMEORIGIN');
    h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    h.set('strict-transport-security', HSTS);
    h.set('cross-origin-opener-policy', 'same-origin');
    h.set('content-security-policy', PUBLIC_CSP);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }
}
